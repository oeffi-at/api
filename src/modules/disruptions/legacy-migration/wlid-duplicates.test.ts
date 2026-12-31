// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import {
  clusterRows,
  median,
  removableRowIds,
  summarizeLevel,
  summarizeLifecycle,
  summarizeLifetimes,
  toDupRow,
  topWlIds,
  viennaDay,
  viennaMonth,
} from './wlid-duplicates.js'
import type { LegacyDupRow, RawLegacyRow } from './wlid-duplicates.js'

function raw(overrides: Partial<RawLegacyRow> & { id: number }): RawLegacyRow {
  return {
    wlId: 'ivu_1_1',
    createdAt: new Date('2024-06-19T08:00:00Z'),
    deletedAt: null,
    category: 3,
    title: 'Bauarbeiten',
    description: 'Betrieb ab Kliebergasse',
    startTime: new Date('2024-06-19T00:00:00Z'),
    endTime: new Date('2024-06-20T00:00:00Z'),
    ...overrides,
  }
}

function rows(...inputs: RawLegacyRow[]): LegacyDupRow[] {
  return inputs.map((input) => toDupRow(input)!)
}

describe('toDupRow', () => {
  it('skips rows without a usable wl_id or creation time', () => {
    expect(toDupRow(raw({ id: 1, wlId: null }))).toBeNull()
    expect(toDupRow(raw({ id: 1, wlId: '  ' }))).toBeNull()
    expect(toDupRow(raw({ id: 1, createdAt: null }))).toBeNull()
    expect(toDupRow(raw({ id: 1, createdAt: new Date('0000-00-00') }))).toBeNull()
  })

  it('keeps equal content equal and tells different content apart', () => {
    const [a, b, c] = rows(
      raw({ id: 1 }),
      raw({ id: 2, createdAt: new Date('2024-06-19T09:00:00Z') }),
      raw({ id: 3, description: 'Betrieb ab Lange Gasse' }),
    )
    expect(a!.contentKey).toBe(b!.contentKey)
    expect(a!.strictKey).toBe(b!.strictKey)
    expect(a!.contentKey).not.toBe(c!.contentKey)
  })

  it('separates the strict key by start/end time but not the content key', () => {
    const [a, b] = rows(raw({ id: 1 }), raw({ id: 2, startTime: new Date('2024-06-20T00:00:00Z') }))
    expect(a!.contentKey).toBe(b!.contentKey)
    expect(a!.strictKey).not.toBe(b!.strictKey)
  })
})

describe('clusterRows', () => {
  const sample = rows(
    raw({ id: 1 }),
    raw({ id: 2, createdAt: new Date('2024-06-19T09:00:00Z') }),
    raw({
      id: 3,
      createdAt: new Date('2024-06-20T09:00:00Z'),
      startTime: new Date('2024-06-20T00:00:00Z'),
    }),
    raw({ id: 4, wlId: 'ivu_2_2' }),
    raw({ id: 5, wlId: 'ivu_1_1', description: 'etwas anderes' }),
  )

  it('rule "strict" needs identical times as well', () => {
    const clusters = clusterRows(sample, 'strict')
    expect(clusters).toHaveLength(1)
    expect(clusters[0]!.rows.map((row) => row.id)).toEqual([1, 2])
  })

  it('rule "content" ignores the times but not the content', () => {
    const clusters = clusterRows(sample, 'content')
    expect(clusters).toHaveLength(1)
    expect(clusters[0]!.rows.map((row) => row.id)).toEqual([1, 2, 3])
  })

  it('rule "wlid" ignores the content too', () => {
    const clusters = clusterRows(sample, 'wlid')
    expect(clusters).toHaveLength(1)
    // oldest first: 1 and 5 share the creation time (id breaks the tie)
    expect(clusters[0]!.rows.map((row) => row.id)).toEqual([1, 5, 2, 3])
  })

  it('never clusters different wl_ids and orders by creation', () => {
    const clusters = clusterRows(
      rows(
        raw({ id: 9, createdAt: new Date('2024-06-19T10:00:00Z') }),
        raw({ id: 8, createdAt: new Date('2024-06-19T08:00:00Z') }),
        raw({ id: 7, wlId: 'ivu_9_9', createdAt: new Date('2024-06-19T08:00:00Z') }),
      ),
      'content',
    )
    expect(clusters).toHaveLength(1)
    expect(clusters[0]!.rows.map((row) => row.id)).toEqual([8, 9])
  })
})

describe('summarizeLevel / removableRowIds', () => {
  const clusters = clusterRows(
    rows(
      raw({ id: 1, createdAt: new Date('2024-06-30T21:30:00Z') }), // 2024-06-30 23:30 Vienna
      raw({ id: 2, createdAt: new Date('2024-06-30T22:30:00Z') }), // 2024-07-01 00:30 Vienna
      raw({ id: 3, createdAt: new Date('2024-07-02T10:00:00Z') }),
      raw({ id: 4, wlId: 'ivu_2_2' }),
    ),
    'content',
  )

  it('counts everything but the oldest row of a cluster as removable', () => {
    const summary = summarizeLevel(clusters)
    expect(summary.clusters).toBe(1)
    expect(summary.rowsInClusters).toBe(3)
    expect(summary.removable).toBe(2)
    expect(summary.largestCluster).toBe(3)
    expect(removableRowIds(clusters)).toEqual([2, 3])
  })

  it('buckets removable rows by Vienna month', () => {
    expect(summarizeLevel(clusters).removableByMonth).toEqual({ '2024-07': 2 })
  })

  it('knows the Vienna month boundary', () => {
    expect(viennaMonth(Date.parse('2024-06-30T21:59:59Z'))).toBe('2024-06')
    expect(viennaMonth(Date.parse('2024-06-30T22:00:00Z'))).toBe('2024-07')
  })
})

describe('summarizeLifecycle', () => {
  it('tells delete → re-insert apart from overlapping copies', () => {
    const clusters = clusterRows(
      rows(
        raw({
          id: 1,
          createdAt: new Date('2024-06-19T08:00:00Z'),
          deletedAt: new Date('2024-06-19T08:05:00Z'),
        }),
        // created 60 s after the previous copy was deleted → sequential
        raw({
          id: 2,
          createdAt: new Date('2024-06-19T08:06:00Z'),
          deletedAt: new Date('2024-06-19T09:00:00Z'),
        }),
        // created while the previous copy was still alive → overlapping
        raw({ id: 3, createdAt: new Date('2024-06-19T08:30:00Z') }),
      ),
      'content',
    )
    const lifecycle = summarizeLifecycle(clusters)
    expect(lifecycle.pairs).toBe(2)
    // order by creation: 1 (08:00), 2 (08:06), 3 (08:30)
    expect(lifecycle.sequentialPairs).toBe(1)
    expect(lifecycle.overlappingPairs).toBe(1)
    expect(lifecycle.medianSecondsDeletedToReinserted).toBe(60)
    expect(lifecycle.medianSecondsBetweenCreations).toBe((360 + 1440) / 2)
  })

  it('is empty-safe', () => {
    expect(summarizeLifecycle([])).toEqual({
      pairs: 0,
      sequentialPairs: 0,
      overlappingPairs: 0,
      medianSecondsBetweenCreations: null,
      medianSecondsDeletedToReinserted: null,
    })
    expect(median([])).toBeNull()
  })
})

describe('topWlIds', () => {
  it('ranks wl_ids by rows and counts their distinct contents', () => {
    const top = topWlIds(
      rows(
        raw({ id: 1 }),
        raw({ id: 2, description: 'anders' }),
        raw({ id: 3 }),
        raw({ id: 4, wlId: 'ivu_2_2' }),
        raw({ id: 5, wlId: 'ivu_2_2' }),
        raw({ id: 6, wlId: 'ivu_3_3' }),
      ),
      5,
    )
    expect(top.map((entry) => [entry.wlId, entry.rows])).toEqual([
      ['ivu_1_1', 3],
      ['ivu_2_2', 2],
    ])
    expect(top[0]!.distinctContent).toBe(2)
  })
})

describe('summarizeLifetimes', () => {
  const minute = 60_000
  const base = Date.parse('2024-06-18T14:00:00Z')
  const row = (id: number, wlId: string, offsetMin: number, lifetimeMin: number | null) =>
    toDupRow(
      raw({
        id,
        wlId,
        createdAt: new Date(base + offsetMin * minute),
        deletedAt:
          lifetimeMin === null ? null : new Date(base + (offsetMin + lifetimeMin) * minute),
      }),
    )!

  it('buckets rows by lifetime class and counts rows without a deletion', () => {
    const summary = summarizeLifetimes(
      [
        row(1, 'a', 0, 4), // <5min
        row(2, 'a', 10, 10), // 5-15min
        row(3, 'b', 20, 30), // 15-60min
        row(4, 'b', 30, 120), // 1-6h
        row(5, 'c', 40, 600), // 6-24h
        row(6, 'c', 50, 3000), // >=24h
        row(7, 'd', 60, null), // never deleted
      ],
      'day',
    )
    expect(summary.histogram).toEqual({
      '<5min': 1,
      '5-15min': 1,
      '15-60min': 1,
      '1-6h': 1,
      '6-24h': 1,
      '>=24h': 1,
    })
    expect(summary.neverDeleted).toBe(1)
    expect(summary.perBucket).toHaveLength(1)
    expect(summary.perBucket[0]).toMatchObject({
      bucket: '2024-06-18',
      rows: 7,
      distinctWlIds: 4,
      deleted: 6,
      neverDeleted: 1,
      under15min: 2,
    })
    expect(summary.perBucket[0]!.medianLifetimeSeconds).toBe(((30 + 120) / 2) * 60)
  })

  it('groups per Vienna day or month and orders them', () => {
    const rowsList = [
      row(1, 'a', 0, 5), // 2024-06-18 16:00 Vienna
      row(2, 'a', 9 * 60, 5), // 2024-06-19 01:00 Vienna
      row(3, 'a', 14 * 24 * 60, 5), // 2024-07-02
    ]
    expect(summarizeLifetimes(rowsList, 'day').perBucket.map((b) => b.bucket)).toEqual([
      '2024-06-18',
      '2024-06-19',
      '2024-07-02',
    ])
    expect(summarizeLifetimes(rowsList, 'month').perBucket.map((b) => [b.bucket, b.rows])).toEqual([
      ['2024-06', 2],
      ['2024-07', 1],
    ])
    expect(viennaDay(Date.parse('2024-06-18T21:59:59Z'))).toBe('2024-06-18')
    expect(viennaDay(Date.parse('2024-06-18T22:00:00Z'))).toBe('2024-06-19')
  })

  it('keeps deletions before the creation out of the lifetimes', () => {
    const summary = summarizeLifetimes([row(1, 'a', 10, -5), row(2, 'a', 20, 3)], 'day')
    expect(summary.inconsistent).toBe(1)
    expect(summary.histogram['<5min']).toBe(1)
    expect(summary.perBucket[0]!.deleted).toBe(1)
  })

  it('is empty-safe', () => {
    const summary = summarizeLifetimes([], 'month')
    expect(summary.perBucket).toEqual([])
    expect(summary.neverDeleted).toBe(0)
  })
})

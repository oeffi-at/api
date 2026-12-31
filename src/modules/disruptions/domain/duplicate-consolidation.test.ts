// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import {
  countDuplicates,
  isLongRunningNoticeText,
  planConsolidation,
} from './duplicate-consolidation.js'
import type { ConsolidationCandidate } from './duplicate-consolidation.js'

const T0 = 1_700_000_000

function candidate(
  id: number,
  groupingKey: string,
  offsetSeconds: number | null = 0,
  confirmationCount = 0,
): ConsolidationCandidate {
  return {
    id,
    publicId: `slug-${id}`,
    groupingKey,
    startTimeSeconds: offsetSeconds === null ? null : T0 + offsetSeconds,
    confirmationCount,
  }
}

describe('planConsolidation', () => {
  it('returns nothing when every disruption is unique', () => {
    const clusters = planConsolidation([candidate(1, 'k1'), candidate(2, 'k2')])

    expect(clusters).toEqual([])
    expect(countDuplicates(clusters)).toBe(0)
  })

  it('folds same-key rows inside the window, keeping the oldest id canonical', () => {
    // The real case: 8 Wiener-Linien POIs for one event, one per affected
    // stop, all with identical content and start time.
    const clusters = planConsolidation([
      candidate(30, 'k1', 0),
      candidate(10, 'k1', 0),
      candidate(20, 'k1', 0),
    ])

    expect(clusters).toHaveLength(1)
    expect(clusters[0]?.canonical.id).toBe(10)
    expect(clusters[0]?.duplicates.map((d) => d.id)).toEqual([20, 30])
    expect(countDuplicates(clusters)).toBe(2)
  })

  it('is independent of input order', () => {
    const ascending = planConsolidation([candidate(1, 'k1'), candidate(2, 'k1')])
    const descending = planConsolidation([candidate(2, 'k1'), candidate(1, 'k1')])

    expect(descending).toEqual(ascending)
  })

  it('never merges rows with different grouping keys', () => {
    expect(planConsolidation([candidate(1, 'k1'), candidate(2, 'k2')])).toEqual([])
  })

  it('splits rows whose start times lie outside the window', () => {
    // Same station, two genuinely separate maintenance windows — must stay
    // two rows (the "Südtiroler Platz" case from the GUI report).
    const clusters = planConsolidation([candidate(1, 'k1', 0), candidate(2, 'k1', 2000)])

    expect(clusters).toEqual([])
  })

  it('chains transitively, matching planGrouping rather than pairwise-to-first', () => {
    const clusters = planConsolidation([
      candidate(1, 'k1', 0),
      candidate(2, 'k1', 1000),
      candidate(3, 'k1', 2000),
    ])

    expect(clusters).toHaveLength(1)
    expect(clusters[0]?.canonical.id).toBe(1)
    expect(clusters[0]?.duplicates.map((d) => d.id)).toEqual([2, 3])
  })

  it('treats null start times as 0, so they cluster with each other', () => {
    const clusters = planConsolidation([candidate(1, 'k1', null), candidate(2, 'k1', null)])

    expect(clusters).toHaveLength(1)
    expect(clusters[0]?.duplicates.map((d) => d.id)).toEqual([2])
  })

  it('produces independent clusters per grouping key', () => {
    const clusters = planConsolidation([
      candidate(1, 'k1'),
      candidate(2, 'k1'),
      candidate(3, 'k2'),
      candidate(4, 'k2'),
    ])

    expect(clusters).toHaveLength(2)
    expect(countDuplicates(clusters)).toBe(2)
  })

  it('respects a custom window', () => {
    const clusters = planConsolidation([candidate(1, 'k1', 0), candidate(2, 'k1', 2000)], 3000)

    expect(clusters).toHaveLength(1)
  })

  describe('stop notices running the same text concurrently (Nachtrag 2026-12-02)', () => {
    // 26E "Busse halten / Hoßplatz 11" on 2026-12-02: one row since 00:00
    // (Vienna), a second one from 14:46 with the same text and line.
    const notice = (
      id: number,
      offsetSeconds: number,
      endOffsetSeconds: number | null,
      lines: string[] | null = ['26E'],
    ): ConsolidationCandidate => ({
      ...candidate(id, 'busse-halten-hossplatz', offsetSeconds),
      stopNoticeLineKey: lines ? JSON.stringify(lines) : null,
      endTimeSeconds: endOffsetSeconds === null ? null : T0 + endOffsetSeconds,
    })

    it('folds them although their starts lie hours apart', () => {
      const clusters = planConsolidation([
        notice(20, 14 * 3600 + 46 * 60, 24 * 3600 - 1),
        notice(10, 0, 24 * 3600 - 1),
      ])

      expect(clusters).toHaveLength(1)
      expect(clusters[0]?.canonical.id).toBe(10)
      expect(clusters[0]?.duplicates.map((d) => d.id)).toEqual([20])
    })

    it('needs both announced ends', () => {
      expect(planConsolidation([notice(1, 0, null), notice(2, 6 * 3600, null)])).toEqual([])
      expect(planConsolidation([notice(1, 0, 86_000), notice(2, 6 * 3600, null)])).toEqual([])
    })

    it('keeps notices apart whose announced windows do not overlap', () => {
      expect(planConsolidation([notice(1, 0, 3600), notice(2, 3 * 3600, 4 * 3600)])).toEqual([])
    })

    it('keeps notices of different lines apart', () => {
      expect(
        planConsolidation([notice(1, 0, 86_000), notice(2, 6 * 3600, 86_000, ['25'])]),
      ).toEqual([])
    })

    it('does not apply to rows without lines or to other rows', () => {
      expect(
        planConsolidation([notice(1, 0, 86_000, null), notice(2, 6 * 3600, 86_000, null)]),
      ).toEqual([])
      expect(planConsolidation([candidate(1, 'k1', 0), candidate(2, 'k1', 6 * 3600)])).toEqual([])
    })

    it('joins a notice to a chain it overlaps, keeping the oldest id', () => {
      const clusters = planConsolidation([
        notice(5, 0, 86_000),
        notice(6, 600, 86_000),
        notice(7, 8 * 3600, 86_000),
      ])

      expect(clusters).toHaveLength(1)
      expect(clusters[0]?.canonical.id).toBe(5)
      expect(clusters[0]?.duplicates.map((d) => d.id)).toEqual([6, 7])
    })
  })

  describe('isLongRunningNoticeText', () => {
    it('accepts texts without a cause or with construction only', () => {
      expect(isLongRunningNoticeText({ title: 'Busse halten\nHoßplatz 11', description: '' })).toBe(
        true,
      )
      expect(
        isLongRunningNoticeText({ title: 'Gleisbauarbeiten\nKein Betrieb', description: '' }),
      ).toBe(true)
    })

    it('rejects acute texts (prod replay 2026-10/11: 41 cases)', () => {
      expect(
        isLongRunningNoticeText({ title: 'Fahrtbehinderung\nFalschparker', description: '' }),
      ).toBe(false)
      expect(
        isLongRunningNoticeText({
          title: 'Fahrtbehinderung\nwegen Rettungseinsatz',
          description: '',
        }),
      ).toBe(false)
    })
  })
})

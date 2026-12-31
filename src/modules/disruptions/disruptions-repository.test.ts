// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { aggregateGroupTimes, withAggregatedTimes } from './disruptions-repository.js'
import type { ImportEntry } from './disruptions-repository.js'
import type { NormalizedEntry } from './normalizer.js'

/**
 * `importDisruptionsBatch` itself needs a real DB (transaction, upserts,
 * deletion guard) — covered in
 * tests/integration/wiener-linien-import.integration.test.ts, including
 * the multi-tick disruption_versions-stability regression this helper
 * exists for. Only the pure time-aggregation helper is unit-tested here.
 *
 * aggregateGroupTimes only reads normalized.startTime/endTime/resumeTime —
 * every other NormalizedEntry field is irrelevant to it, so this factory
 * fills them with fixed, plausible defaults and lets each test override
 * just the time fields under test.
 */
function makeEntry(overrides: Partial<NormalizedEntry> = {}): ImportEntry {
  return {
    normalized: {
      externalId: 'R1-1',
      providerId: 'wiener-linien',
      operatorId: 1,
      categoryId: 3,
      kind: 'disruption',
      classifierVersion: 4,
      isNews: false,
      isStopChange: false,
      title: 'Fahrtbehinderung',
      description: 'Fahrtbehinderung',
      descriptionHtml: 'Fahrtbehinderung',
      startTime: null,
      endTime: null,
      resumeTime: null,
      contentHash: 'hash',
      groupingKey: 'key',
      providerMeta: {},
      relatedLineNames: [],
      kindMeta: null,
      ...overrides,
    },
  }
}

describe('aggregateGroupTimes', () => {
  it('takes the earliest startTime and latest endTime/resumeTime across members', () => {
    const result = aggregateGroupTimes([
      makeEntry({
        startTime: new Date('2026-09-01T05:00:00Z'),
        endTime: new Date('2026-09-01T05:30:00Z'),
        resumeTime: new Date('2026-09-01T05:35:00Z'),
      }),
      makeEntry({
        startTime: new Date('2026-09-01T04:45:00Z'),
        endTime: new Date('2026-09-01T05:45:00Z'),
        resumeTime: new Date('2026-09-01T05:20:00Z'),
      }),
    ])
    expect(result).toEqual({
      startTime: new Date('2026-09-01T04:45:00Z'),
      endTime: new Date('2026-09-01T05:45:00Z'),
      resumeTime: new Date('2026-09-01T05:35:00Z'),
    })
  })

  it('returns null for a field when every member is null for it', () => {
    const result = aggregateGroupTimes([
      makeEntry({ startTime: null, endTime: null, resumeTime: null }),
      makeEntry({ startTime: null, endTime: null, resumeTime: null }),
    ])
    expect(result).toEqual({ startTime: null, endTime: null, resumeTime: null })
  })

  it('is an identity operation for a single-member group', () => {
    const startTime = new Date('2026-09-01T05:00:00Z')
    const endTime = new Date('2026-09-01T05:30:00Z')
    const resumeTime = new Date('2026-09-01T05:35:00Z')
    const result = aggregateGroupTimes([makeEntry({ startTime, endTime, resumeTime })])
    expect(result).toEqual({ startTime, endTime, resumeTime })
  })

  it('ignores members with a null field when another member has a real value', () => {
    const result = aggregateGroupTimes([
      makeEntry({ startTime: null, endTime: null, resumeTime: null }),
      makeEntry({
        startTime: new Date('2026-09-01T05:00:00Z'),
        endTime: new Date('2026-09-01T05:30:00Z'),
        resumeTime: new Date('2026-09-01T05:35:00Z'),
      }),
    ])
    expect(result).toEqual({
      startTime: new Date('2026-09-01T05:00:00Z'),
      endTime: new Date('2026-09-01T05:30:00Z'),
      resumeTime: new Date('2026-09-01T05:35:00Z'),
    })
  })

  it('returns all-null for an empty entries array', () => {
    expect(aggregateGroupTimes([])).toEqual({ startTime: null, endTime: null, resumeTime: null })
  })
})

describe('withAggregatedTimes', () => {
  it('recomputes kind from the aggregated resumeTime instead of keeping the pre-aggregation value', () => {
    // Category 2 ("Störung Lang") with no resume time classifies as
    // 'construction' (kind-classifier.ts); the same category with a real
    // resume time falls through to 'disruption' since the title doesn't
    // match the construction pattern. A group member normalized on its own
    // null resumeTime would get 'construction' from normalizeEntry, but
    // once merged with a sibling that does have a resume time, the
    // aggregated resumeTime is that real value (aggregateGroupTimes takes
    // the max of non-null values) — kind must follow.
    const entry = makeEntry({
      categoryId: 2,
      title: 'Verkehrsunfall',
      kind: 'construction',
      resumeTime: null,
    })
    const aggregatedResumeTime = new Date('2026-09-01T06:00:00Z')

    const result = withAggregatedTimes(entry.normalized, {
      startTime: null,
      endTime: null,
      resumeTime: aggregatedResumeTime,
    })

    expect(result.kind).toBe('disruption')
    // contentHash must also change so upsertDisruptionContent's hash-diff
    // check doesn't skip this as "unchanged" and leave the stale kind
    // persisted forever once every member converges on one hash.
    expect(result.contentHash).not.toBe(entry.normalized.contentHash)
  })

  it('leaves kind as-is when the aggregated times do not change its classification', () => {
    const entry = makeEntry({
      categoryId: 3,
      title: 'Fahrtbehinderung',
      kind: 'disruption',
      startTime: new Date('2026-09-01T05:00:00Z'),
    })

    const result = withAggregatedTimes(entry.normalized, {
      startTime: new Date('2026-09-01T05:00:00Z'),
      endTime: null,
      resumeTime: null,
    })

    expect(result.kind).toBe('disruption')
  })
})

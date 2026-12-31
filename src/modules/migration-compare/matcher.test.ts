// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { matchDisruptions } from './matcher.js'
import type { ComparableDisruption } from './comparable-disruption.js'

function disruption(overrides: Partial<ComparableDisruption> = {}): ComparableDisruption {
  return {
    title: 'U1 Sperre',
    startTimeEpoch: 1_700_000_000,
    endTimeEpoch: 1_700_003_600,
    kind: 'disruption',
    categoryTitle: 'Störung',
    deleted: false,
    lineNames: ['U1'],
    ...overrides,
  }
}

describe('matchDisruptions', () => {
  it('matches a legacy/v1 pair with the same title and start time', () => {
    const legacy = [disruption()]
    const v1 = [disruption({ kind: 'construction' })] // other fields may legitimately differ — matching is on title+time only
    const result = matchDisruptions(legacy, v1)
    expect(result.matched).toHaveLength(1)
    expect(result.unmatchedLegacy).toHaveLength(0)
    expect(result.unmatchedV1).toHaveLength(0)
  })

  it('matches case-insensitively', () => {
    const legacy = [disruption({ title: 'u1 sperre' })]
    const v1 = [disruption({ title: 'U1 SPERRE' })]
    expect(matchDisruptions(legacy, v1).matched).toHaveLength(1)
  })

  it('bucket-matches start times within the same minute', () => {
    // 1_699_999_980 is exactly minute-aligned (divisible by 60).
    const legacy = [disruption({ startTimeEpoch: 1_699_999_980 })]
    const v1 = [disruption({ startTimeEpoch: 1_699_999_980 + 30 })]
    expect(matchDisruptions(legacy, v1).matched).toHaveLength(1)
  })

  it('does not match across different minute buckets', () => {
    const legacy = [disruption({ startTimeEpoch: 1_699_999_980 })]
    const v1 = [disruption({ startTimeEpoch: 1_699_999_980 + 90 })]
    const result = matchDisruptions(legacy, v1)
    expect(result.matched).toHaveLength(0)
    expect(result.unmatchedLegacy).toHaveLength(1)
    expect(result.unmatchedV1).toHaveLength(1)
  })

  it('does not match different titles', () => {
    const legacy = [disruption({ title: 'U1 Sperre' })]
    const v1 = [disruption({ title: 'U3 Sperre' })]
    const result = matchDisruptions(legacy, v1)
    expect(result.matched).toHaveLength(0)
    expect(result.unmatchedLegacy).toHaveLength(1)
    expect(result.unmatchedV1).toHaveLength(1)
  })

  it('matches null start times to each other, not to a real timestamp', () => {
    const legacy = [disruption({ startTimeEpoch: null })]
    const v1 = [disruption({ startTimeEpoch: null })]
    expect(matchDisruptions(legacy, v1).matched).toHaveLength(1)
  })

  it('one-to-one matches duplicates, leaving extras unmatched', () => {
    const legacy = [disruption(), disruption()]
    const v1 = [disruption()]
    const result = matchDisruptions(legacy, v1)
    expect(result.matched).toHaveLength(1)
    expect(result.unmatchedLegacy).toHaveLength(1)
    expect(result.unmatchedV1).toHaveLength(0)
  })
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { isWordIdenticalResumption, nextViennaHour } from './word-identical-resumption.js'
import type { ResumptionInput } from './word-identical-resumption.js'

// 18.11.2026 23:59 Vienna (CET, UTC+1).
const END = new Date('2026-11-18T22:59:00Z')

function input(overrides: Partial<ResumptionInput> = {}): ResumptionInput {
  return {
    kind: 'construction',
    isNews: false,
    previousGroupingKey: 'v2|3|construction|abc',
    incomingGroupingKey: 'v2|3|construction|abc',
    previousContentKnown: true,
    contentChanged: false,
    endTime: END,
    resumeTime: null,
    endedAt: new Date('2026-11-18T23:01:00Z'),
    // 19.11. 04:45 Vienna — the observed re-issue time of 5B Pappenheimgasse.
    observedAt: new Date('2026-11-19T03:45:00Z'),
    ...overrides,
  }
}

describe('nextViennaHour', () => {
  it('returns the next 08:00 Vienna after a late-evening end (winter time)', () => {
    expect(nextViennaHour(END, 8).toISOString()).toBe('2026-11-19T07:00:00.000Z')
  })

  it('returns the same day when the end lies before 08:00', () => {
    expect(nextViennaHour(new Date('2026-11-19T04:00:00Z'), 8).toISOString()).toBe(
      '2026-11-19T07:00:00.000Z',
    )
  })

  it('moves to the next day exactly at 08:00 and handles summer time and month ends', () => {
    expect(nextViennaHour(new Date('2026-11-19T07:00:00Z'), 8).toISOString()).toBe(
      '2026-11-20T07:00:00.000Z',
    )
    expect(nextViennaHour(new Date('2026-07-31T21:59:00Z'), 8).toISOString()).toBe(
      '2026-08-01T06:00:00.000Z',
    )
  })

  it('crosses the autumn clock change (CEST → CET)', () => {
    // 24.10.2026 23:59 CEST; clocks go back on 25.10. at 03:00.
    expect(nextViennaHour(new Date('2026-10-24T21:59:00Z'), 8).toISOString()).toBe(
      '2026-10-25T07:00:00.000Z',
    )
  })
})

describe('isWordIdenticalResumption', () => {
  it('resumes a construction stop notice re-issued word-identically the next morning', () => {
    expect(isWordIdenticalResumption(input())).toBe(true)
  })

  it('accepts the reappearance right up to 08:00 Vienna, not after', () => {
    expect(isWordIdenticalResumption(input({ observedAt: new Date('2026-11-19T07:00:00Z') }))).toBe(
      true,
    )
    expect(isWordIdenticalResumption(input({ observedAt: new Date('2026-11-19T07:01:00Z') }))).toBe(
      false,
    )
  })

  it('uses the resume time over the end time as the effective end', () => {
    expect(
      isWordIdenticalResumption(
        input({
          endTime: new Date('2026-11-25T22:59:00Z'),
          resumeTime: END,
        }),
      ),
    ).toBe(true)
  })

  it('never resumes elevator notices or news', () => {
    expect(isWordIdenticalResumption(input({ kind: 'elevator' }))).toBe(false)
    expect(isWordIdenticalResumption(input({ isNews: true }))).toBe(false)
  })

  it('needs word-identical, known content and the same grouping key', () => {
    expect(isWordIdenticalResumption(input({ contentChanged: true }))).toBe(false)
    expect(isWordIdenticalResumption(input({ previousContentKnown: false }))).toBe(false)
    expect(isWordIdenticalResumption(input({ previousGroupingKey: null }))).toBe(false)
    expect(isWordIdenticalResumption(input({ incomingGroupingKey: 'v2|2|construction|abc' }))).toBe(
      false,
    )
  })

  it('does not resume a notice that was withdrawn before its announced end', () => {
    expect(isWordIdenticalResumption(input({ endedAt: new Date('2026-11-18T20:00:00Z') }))).toBe(
      false,
    )
    // Within the tolerance (feed refreshed a few minutes early) still counts.
    expect(isWordIdenticalResumption(input({ endedAt: new Date('2026-11-18T22:50:00Z') }))).toBe(
      true,
    )
  })

  it('needs a known end and a known departure', () => {
    expect(isWordIdenticalResumption(input({ endTime: null }))).toBe(false)
    expect(isWordIdenticalResumption(input({ endedAt: null }))).toBe(false)
  })
})

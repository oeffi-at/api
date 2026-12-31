// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import {
  effectiveGroupEnd,
  effectiveMemberEnd,
  isGroupExpectedExpired,
  planMemberPresence,
} from './member-lifecycle.js'
import type { MemberState } from './member-lifecycle.js'

const NOW = new Date('2026-09-26T23:30:00.000Z')
const T22 = new Date('2026-09-26T22:00:00.000Z')
const T23 = new Date('2026-09-26T23:00:00.000Z')
const FUTURE = new Date('2026-09-27T08:00:00.000Z')

function member(overrides: Partial<MemberState> = {}): MemberState {
  return { endTime: null, resumeTime: null, isPresent: true, missingSinceAt: null, ...overrides }
}

describe('effectiveMemberEnd', () => {
  // Nachtrag 2026-12-04 zu ADR-0035: „Demonstration“ 22.10., start 16:00, end 13:44.
  it('ignores an end before the start, keeps an end equal to it', () => {
    expect(
      effectiveMemberEnd('disruption', { startTime: T23, endTime: T22, resumeTime: null }),
    ).toBeNull()
    expect(
      effectiveMemberEnd('disruption', { startTime: T22, endTime: T22, resumeTime: null }),
    ).toEqual(T22)
    expect(
      effectiveMemberEnd('disruption', { startTime: T22, endTime: T23, resumeTime: null }),
    ).toEqual(T23)
  })

  it('lets a known resume time take precedence over the end time', () => {
    expect(effectiveMemberEnd('disruption', { endTime: T22, resumeTime: T23 })).toEqual(T23)
  })

  it('keeps that precedence even when the resume time lies before the end time', () => {
    expect(effectiveMemberEnd('disruption', { endTime: T23, resumeTime: T22 })).toEqual(T22)
  })

  it('falls back to the end time without a resume time', () => {
    expect(effectiveMemberEnd('disruption', { endTime: T22, resumeTime: null })).toEqual(T22)
  })

  it('is unknown without any time', () => {
    expect(effectiveMemberEnd('disruption', { endTime: null, resumeTime: null })).toBeNull()
  })

  it('never derives an end for an elevator from its repair-slot window', () => {
    expect(effectiveMemberEnd('elevator', { endTime: T22, resumeTime: T23 })).toBeNull()
  })

  // Real: "D, 1, 2, 71: Aktuelle Wetterlage" (2026-11-19) — start = resume, no end.
  it('ignores a resume time equal to the start (unknown end)', () => {
    expect(
      effectiveMemberEnd('disruption', { startTime: T22, endTime: null, resumeTime: T22 }),
    ).toBeNull()
  })

  it('ignores a resume time before the start and falls back to the end time', () => {
    expect(
      effectiveMemberEnd('disruption', { startTime: T23, endTime: FUTURE, resumeTime: T22 }),
    ).toEqual(FUTURE)
  })

  it('keeps a resume time after the start', () => {
    expect(
      effectiveMemberEnd('disruption', { startTime: T22, endTime: FUTURE, resumeTime: T23 }),
    ).toEqual(T23)
  })
})

describe('effectiveGroupEnd / isGroupExpectedExpired', () => {
  it('two members both over → expected expired, at the later end', () => {
    const members = [member({ endTime: T22 }), member({ resumeTime: T23 })]
    expect(effectiveGroupEnd('disruption', members)).toEqual(T23)
    expect(isGroupExpectedExpired('disruption', members, NOW)).toBe(true)
  })

  it('member A over, member B in the future → not expired', () => {
    const members = [member({ endTime: T22 }), member({ endTime: FUTURE })]
    expect(effectiveGroupEnd('disruption', members)).toEqual(FUTURE)
    expect(isGroupExpectedExpired('disruption', members, NOW)).toBe(false)
  })

  it('member A over, member B without any time → unknown, not expired', () => {
    const members = [member({ endTime: T22 }), member()]
    expect(effectiveGroupEnd('disruption', members)).toBeNull()
    expect(isGroupExpectedExpired('disruption', members, NOW)).toBe(false)
  })

  it('member end 22:00 with resume 23:00 → 23:00', () => {
    expect(effectiveGroupEnd('disruption', [member({ endTime: T22, resumeTime: T23 })])).toEqual(
      T23,
    )
  })

  it('23:00 + unknown → unknown, not 23:00', () => {
    expect(effectiveGroupEnd('disruption', [member({ endTime: T23 }), member()])).toBeNull()
  })

  it('treats a member without persisted state as unknown', () => {
    expect(effectiveGroupEnd('disruption', [member({ endTime: T22 }), null])).toBeNull()
  })

  it('ignores a member that is no longer present', () => {
    const members = [member({ endTime: T22 }), member({ isPresent: false })]
    expect(effectiveGroupEnd('disruption', members)).toEqual(T22)
  })

  it('still counts a pending (missing once) member', () => {
    const members = [member({ endTime: T22 }), member({ missingSinceAt: T22 })]
    expect(effectiveGroupEnd('disruption', members)).toBeNull()
  })

  it('is unknown without any member', () => {
    expect(effectiveGroupEnd('disruption', [])).toBeNull()
  })

  it('falls back to the last composition of an event that ended by disappearing', () => {
    const earlier = new Date('2026-09-26T10:00:00.000Z')
    const last = new Date('2026-09-26T21:00:00.000Z')
    // Left the group long before (unknown end) — not part of the final composition.
    const leftEarly = member({ isPresent: false, missingSinceAt: earlier })
    const finalA = member({ isPresent: false, missingSinceAt: last, endTime: T22 })
    const finalB = member({ isPresent: false, missingSinceAt: last, resumeTime: T23 })
    expect(effectiveGroupEnd('disruption', [leftEarly, finalA, finalB])).toEqual(T23)
    expect(
      effectiveGroupEnd('disruption', [finalA, member({ isPresent: false, missingSinceAt: last })]),
    ).toBeNull()
  })

  it('is always unknown for elevators', () => {
    expect(effectiveGroupEnd('elevator', [member({ endTime: T22 })])).toBeNull()
    expect(isGroupExpectedExpired('elevator', [member({ endTime: T22 })], NOW)).toBe(false)
  })

  it('is inclusive at exactly the observation instant', () => {
    expect(isGroupExpectedExpired('disruption', [member({ endTime: NOW })], NOW)).toBe(true)
  })
})

describe('planMemberPresence', () => {
  const T1 = new Date('2026-09-26T12:00:00.000Z')
  const T2 = new Date('2026-09-26T12:05:00.000Z')

  it('takes a sighting over on any tick, also resetting a pending or absent member', () => {
    expect(planMemberPresence(null, true, false, T1)).toEqual({
      isPresent: true,
      missingSinceAt: null,
    })
    expect(planMemberPresence({ isPresent: true, missingSinceAt: T1 }, true, false, T2)).toEqual({
      isPresent: true,
      missingSinceAt: null,
    })
    expect(planMemberPresence({ isPresent: false, missingSinceAt: T1 }, true, true, T2)).toEqual({
      isPresent: true,
      missingSinceAt: null,
    })
  })

  it('changes nothing for an unseen member on a guard-blocked tick', () => {
    expect(planMemberPresence(null, false, false, T1)).toBeNull()
    expect(
      planMemberPresence({ isPresent: true, missingSinceAt: null }, false, false, T1),
    ).toBeNull()
    expect(planMemberPresence({ isPresent: true, missingSinceAt: T1 }, false, false, T2)).toBeNull()
  })

  it('first accepted miss → pending, still present', () => {
    expect(planMemberPresence({ isPresent: true, missingSinceAt: null }, false, true, T1)).toEqual({
      isPresent: true,
      missingSinceAt: T1,
    })
    expect(planMemberPresence(null, false, true, T1)).toEqual({
      isPresent: true,
      missingSinceAt: T1,
    })
  })

  it('second accepted miss → absent', () => {
    expect(planMemberPresence({ isPresent: true, missingSinceAt: T1 }, false, true, T2)).toEqual({
      isPresent: false,
      missingSinceAt: T1,
    })
  })

  it('never advances twice within the same observation instant', () => {
    expect(planMemberPresence({ isPresent: true, missingSinceAt: T1 }, false, true, T1)).toBeNull()
  })

  it('leaves an already absent member alone', () => {
    expect(planMemberPresence({ isPresent: false, missingSinceAt: T1 }, false, true, T2)).toBeNull()
  })
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { isDeletionSafe } from './deletion-guard.js'
import { isExpectedExpiredDisruption, planMissingTermination } from './expected-expiry.js'
import type { MemberState } from './member-lifecycle.js'

const NOW = new Date('2026-09-26T22:00:02.000Z')
const PAST = new Date('2026-09-26T20:00:00.000Z')
const FUTURE = new Date('2026-09-27T20:00:00.000Z')

/** A single-member disruption by default; pass `members` for a group. */
function candidate(overrides: {
  kind?: string
  endTime?: Date | null
  resumeTime?: Date | null
  members?: Array<MemberState | null>
}) {
  const { kind = 'disruption', endTime = null, resumeTime = null, members } = overrides
  return {
    kind,
    members: members ?? [{ endTime, resumeTime, isPresent: true, missingSinceAt: null }],
  }
}

function member(endTime: Date | null, overrides: Partial<MemberState> = {}): MemberState {
  return { endTime, resumeTime: null, isPresent: true, missingSinceAt: null, ...overrides }
}

describe('isExpectedExpiredDisruption', () => {
  it('treats a passed resume time as a regular end', () => {
    expect(isExpectedExpiredDisruption(candidate({ resumeTime: PAST }), NOW)).toBe(true)
  })

  it('treats a passed end time as a regular end when no resume time is known', () => {
    expect(isExpectedExpiredDisruption(candidate({ endTime: PAST }), NOW)).toBe(true)
  })

  it('is inclusive at exactly the observation instant', () => {
    expect(isExpectedExpiredDisruption(candidate({ resumeTime: NOW }), NOW)).toBe(true)
    expect(isExpectedExpiredDisruption(candidate({ endTime: NOW }), NOW)).toBe(true)
  })

  it('never treats an entry without any time as ended', () => {
    expect(isExpectedExpiredDisruption(candidate({}), NOW)).toBe(false)
  })

  it('does not treat a future time as ended', () => {
    expect(isExpectedExpiredDisruption(candidate({ resumeTime: FUTURE }), NOW)).toBe(false)
    expect(isExpectedExpiredDisruption(candidate({ endTime: FUTURE }), NOW)).toBe(false)
  })

  it('lets a future resume time win over an already passed end time', () => {
    expect(isExpectedExpiredDisruption(candidate({ endTime: PAST, resumeTime: FUTURE }), NOW)).toBe(
      false,
    )
  })

  it('never uses an elevator notice’s repair-slot window as its end', () => {
    expect(isExpectedExpiredDisruption(candidate({ kind: 'elevator', endTime: PAST }), NOW)).toBe(
      false,
    )
    expect(
      isExpectedExpiredDisruption(candidate({ kind: 'elevator', resumeTime: PAST }), NOW),
    ).toBe(false)
  })

  it('judges a group by every current member, never by the aggregated maximum', () => {
    expect(
      isExpectedExpiredDisruption(candidate({ members: [member(PAST), member(PAST)] }), NOW),
    ).toBe(true)
    expect(
      isExpectedExpiredDisruption(candidate({ members: [member(PAST), member(FUTURE)] }), NOW),
    ).toBe(false)
    // 23:00 + unknown is unknown, not 23:00.
    expect(
      isExpectedExpiredDisruption(candidate({ members: [member(PAST), member(null)] }), NOW),
    ).toBe(false)
  })

  it('treats a member without persisted state as unknown', () => {
    expect(isExpectedExpiredDisruption(candidate({ members: [member(PAST), null] }), NOW)).toBe(
      false,
    )
    expect(isExpectedExpiredDisruption(candidate({ members: [] }), NOW)).toBe(false)
  })

  it('ignores a member that already left the current event', () => {
    expect(
      isExpectedExpiredDisruption(
        candidate({ members: [member(PAST), member(null, { isPresent: false })] }),
        NOW,
      ),
    ).toBe(true)
  })

  it('applies to construction notices like any other ending event', () => {
    expect(
      isExpectedExpiredDisruption(candidate({ kind: 'construction', endTime: PAST }), NOW),
    ).toBe(true)
  })
})

describe('planMissingTermination', () => {
  function row(id: string, overrides: Parameters<typeof candidate>[0] = {}) {
    return { id, ...candidate(overrides) }
  }

  it('splits missing entries into identity-retired, expected-expired and guarded', () => {
    const plan = planMissingTermination({
      activeBefore: [
        row('1'),
        row('2', { resumeTime: PAST }),
        row('3'),
        row('4', { endTime: PAST }),
        row('5'),
      ],
      touchedIds: new Set(['1']),
      identityRetiredIds: new Set(['3']),
      observedAt: NOW,
    })

    expect(plan.identityRetiredIds).toEqual(['3'])
    expect(plan.expectedExpiredIds).toEqual(['2', '4'])
    expect(plan.guardedMissingIds).toEqual(['5'])
    // found '1' + suspicious '5'
    expect(plan.guardEligibleBaselineCount).toBe(2)
  })

  it('keeps a still-present entry in the baseline even if its end time passed', () => {
    const plan = planMissingTermination({
      activeBefore: [row('1', { endTime: PAST })],
      touchedIds: new Set(['1']),
      identityRetiredIds: new Set(),
      observedAt: NOW,
    })

    expect(plan.expectedExpiredIds).toEqual([])
    expect(plan.guardEligibleBaselineCount).toBe(1)
  })

  it('keeps an identity-retired disruption that still has a surviving member in the baseline', () => {
    const plan = planMissingTermination({
      activeBefore: [row('1')],
      touchedIds: new Set(['1']),
      identityRetiredIds: new Set(['1']),
      observedAt: NOW,
    })

    expect(plan.identityRetiredIds).toEqual([])
    expect(plan.guardEligibleBaselineCount).toBe(1)
  })

  // The whole point of the separate denominator: 100 active, 70 safely
  // expired, 20 of the remaining 30 missing is 67% — it must still block.
  it('does not let safe expiries dilute a genuinely broken feed', () => {
    const activeBefore = [
      ...Array.from({ length: 70 }, (_, i) => row(`e${i}`, { resumeTime: PAST })),
      ...Array.from({ length: 30 }, (_, i) => row(`r${i}`)),
    ]
    const touchedIds = new Set(Array.from({ length: 10 }, (_, i) => `r${i}`))

    const plan = planMissingTermination({
      activeBefore,
      touchedIds,
      identityRetiredIds: new Set(),
      observedAt: NOW,
    })

    expect(plan.expectedExpiredIds).toHaveLength(70)
    expect(plan.guardedMissingIds).toHaveLength(20)
    expect(plan.guardEligibleBaselineCount).toBe(30)
    expect(isDeletionSafe(plan.guardEligibleBaselineCount, plan.guardedMissingIds.length)).toBe(
      false,
    )
    // The old denominator would have waved it through.
    expect(isDeletionSafe(activeBefore.length, plan.guardedMissingIds.length)).toBe(true)
  })

  // Cron gap: after a long pause the catch-up feed lacks everything that
  // ended meanwhile. Safely ended groups are no guard evidence; a group with
  // one member of unknown end still is.
  it('keeps the guard active for a missing group with one unknown member after a cron gap', () => {
    const activeBefore = [
      ...Array.from({ length: 8 }, (_, i) =>
        row(`ended${i}`, { members: [member(PAST), member(PAST)] }),
      ),
      row('unknown', { members: [member(PAST), member(null)] }),
      row('present'),
    ]
    const plan = planMissingTermination({
      activeBefore,
      touchedIds: new Set(['present']),
      identityRetiredIds: new Set(),
      observedAt: NOW,
    })

    expect(plan.expectedExpiredIds).toHaveLength(8)
    expect(plan.guardedMissingIds).toEqual(['unknown'])
    expect(plan.guardEligibleBaselineCount).toBe(2)
    expect(isDeletionSafe(plan.guardEligibleBaselineCount, plan.guardedMissingIds.length)).toBe(
      true,
    )
  })

  it('matches ids by identity without coercing them', () => {
    const plan = planMissingTermination({
      activeBefore: [row('7')],
      touchedIds: new Set(['7']),
      identityRetiredIds: new Set(),
      observedAt: NOW,
    })

    expect(plan.guardedMissingIds).toEqual([])
  })
})

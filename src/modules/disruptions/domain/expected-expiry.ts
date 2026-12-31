// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Splits the disruptions that went missing from a fresh feed into the
 * buckets the deletion guard (domain/deletion-guard.ts) has to tell apart —
 * see docs/adr/0022-betriebs-benachrichtigungen.md's Nachtrag (2026-09-27).
 *
 * The guard's question is "does this feed look incomplete?". Only an entry
 * the feed would still have to confirm can answer it. Two kinds of missing
 * entries cannot, and are therefore neither counted as suspicious nor kept
 * in the ratio's denominator:
 *
 *  - identity-retired (ADR-0024): this very run confidently decided the
 *    external_id now belongs to a different event.
 *  - expected-expired: every current member's own effective end
 *    (domain/member-lifecycle.ts — resume ?? end, never for elevators)
 *    already lies in the past, so disappearing from the feed is the regular
 *    end of the event. The real case: after the import cron did not run for
 *    a while, the next feed rightly lacks everything that ended in the
 *    meantime — counting those as suspicious made the catch-up import look
 *    like a broken feed. Judged on the persisted per-member state
 *    (disruption_member_state, ADR-0035), never on the aggregated group
 *    times: "23:00 + unknown" is unknown, not 23:00. A member without any
 *    persisted state is unknown too, so pre-ADR-0035 data falls back to the
 *    guard automatically.
 *
 * Keeping both out of the denominator matters as much as keeping them out
 * of the numerator: a large batch of safe terminations must not dilute the
 * ratio and let a genuinely broken feed through (100 active, 70 expired,
 * 20 of the remaining 30 missing is 67%, not 20%).
 *
 * Pure functions — no clock, no DB — see expected-expiry.test.ts.
 */

import { isGroupExpectedExpired } from './member-lifecycle.js'
import type { MemberState } from './member-lifecycle.js'

export interface ExpiryCandidate {
  kind: string
  /**
   * The disruption's current (non-retired) members as they stood before this
   * import tick — `null` for a member without persisted state (unknown).
   */
  members: ReadonlyArray<MemberState | null>
}

/**
 * True when a disruption has regularly ended by `observedAt` — every current
 * member has a known effective end and none lies after `observedAt`. See
 * domain/member-lifecycle.ts#effectiveGroupEnd for the exact rule.
 */
export function isExpectedExpiredDisruption(candidate: ExpiryCandidate, observedAt: Date): boolean {
  return isGroupExpectedExpired(candidate.kind, candidate.members, observedAt)
}

export interface MissingTerminationInput<Id> {
  /** Pre-import active snapshot of the scope. */
  activeBefore: ReadonlyArray<ExpiryCandidate & { id: Id }>
  /** Ids this run matched/updated — present in the feed. */
  touchedIds: ReadonlySet<Id>
  /** Ids this run retired via an ADR-0024 identity divergence. */
  identityRetiredIds: ReadonlySet<Id>
  observedAt: Date
}

export interface MissingTerminationPlan<Id> {
  identityRetiredIds: Id[]
  expectedExpiredIds: Id[]
  /** Missing without a known reason — the only ids the guard may block. */
  guardedMissingIds: Id[]
  /**
   * Size of the baseline the feed still had to confirm: every pre-import
   * active row except identity-retired and expected-expired ones — i.e.
   * the found ones plus `guardedMissingIds`. The guard's denominator.
   */
  guardEligibleBaselineCount: number
}

/**
 * Generic over the id type on purpose: disruption ids come back from the
 * pg driver as strings (bigint), and membership is checked with
 * `Set.has` on the very same values — never coerced (see the warning in
 * disruptions-repository.ts's known-entries grouping).
 */
export function planMissingTermination<Id>(
  input: MissingTerminationInput<Id>,
): MissingTerminationPlan<Id> {
  const identityRetiredIds: Id[] = []
  const expectedExpiredIds: Id[] = []
  const guardedMissingIds: Id[] = []
  let guardEligibleBaselineCount = 0

  for (const row of input.activeBefore) {
    const missing = !input.touchedIds.has(row.id)
    if (missing && input.identityRetiredIds.has(row.id)) {
      identityRetiredIds.push(row.id)
      continue
    }
    if (missing && isExpectedExpiredDisruption(row, input.observedAt)) {
      expectedExpiredIds.push(row.id)
      continue
    }
    guardEligibleBaselineCount++
    if (missing) {
      guardedMissingIds.push(row.id)
    }
  }

  return { identityRetiredIds, expectedExpiredIds, guardedMissingIds, guardEligibleBaselineCount }
}

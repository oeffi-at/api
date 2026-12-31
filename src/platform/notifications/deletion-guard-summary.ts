// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The numbers behind a blocked disruption deletion guard, carried from the
 * import (modules/disruptions/disruptions-repository.ts) to the operator
 * mail (alert-rules.ts) — see ADR-0022's Nachtrag (2026-09-27).
 *
 * `source_status` holds one free-text `message` per source and no
 * structured detail (it is also what GET /v1/context shows), so the numbers
 * travel inside that one line. Formatting and parsing live side by side
 * here so the wording can never drift apart silently — the round-trip is
 * pinned in deletion-guard-summary.test.ts.
 */

/** Wortlaut aus disruptions-repository.ts / run-static-data-import.ts / run-monitor-static-import.ts. */
export const DELETION_GUARD_MESSAGE_PREFIX = 'Massenloeschung uebersprungen'

export interface DeletionGuardSummary {
  /** Active in scope before the import. */
  activeBefore: number
  /** Missing, but their own resume/end time had already passed. */
  expectedExpired: number
  /** Missing because this run retired their id (ADR-0024). */
  identityRetired: number
  /** Active before, minus the two above — what the feed still had to confirm. */
  guardEligible: number
  /** Of `guardEligible`, missing without a known reason. */
  unexpectedMissing: number
}

export function deletionGuardRatioPercent(summary: DeletionGuardSummary): number {
  return summary.guardEligible > 0
    ? Math.round((summary.unexpectedMissing / summary.guardEligible) * 100)
    : 0
}

export function formatDisruptionDeletionGuardMessage(summary: DeletionGuardSummary): string {
  return (
    `${DELETION_GUARD_MESSAGE_PREFIX}: ${summary.unexpectedMissing} von ${summary.guardEligible} ` +
    `noch zu bestaetigenden Stoerungen (${deletionGuardRatioPercent(summary)}%) fehlten unerwartet im Feed ` +
    `(vorher aktiv: ${summary.activeBefore}, regulaer abgelaufen: ${summary.expectedExpired}, ` +
    `ersetzt: ${summary.identityRetired}), wirkt wie ein unvollstaendiger Feed.`
  )
}

const MESSAGE_PATTERN = new RegExp(
  `^${DELETION_GUARD_MESSAGE_PREFIX}: (\\d+) von (\\d+) noch zu bestaetigenden Stoerungen \\(\\d+%\\) ` +
    `fehlten unerwartet im Feed \\(vorher aktiv: (\\d+), regulaer abgelaufen: (\\d+), ersetzt: (\\d+)\\)`,
)

/** `null` for any other wording (static/monitor guards, consolidation, older messages). */
export function parseDisruptionDeletionGuardMessage(
  message: string | null,
): DeletionGuardSummary | null {
  const match = MESSAGE_PATTERN.exec(message ?? '')
  if (!match) {
    return null
  }
  const [, unexpectedMissing, guardEligible, activeBefore, expectedExpired, identityRetired] =
    match.map(Number)
  return {
    activeBefore: activeBefore ?? 0,
    expectedExpired: expectedExpired ?? 0,
    identityRetired: identityRetired ?? 0,
    guardEligible: guardEligible ?? 0,
    unexpectedMissing: unexpectedMissing ?? 0,
  }
}

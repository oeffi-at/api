// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Plausibility check before entries missing from a fresh feed are marked as
 * terminated ("deleted"). Port of libs/Import/DeletionGuard.php — an incomplete or broken feed (e.g. Wiener
 * Linien returns 3 instead of 80 active disruptions due to a server issue)
 * must not cause the remaining 77 genuinely-still-active entries to be
 * wrongly marked as ended.
 *
 * Pure, DB-independent function — see deletion-guard.test.ts, ported from
 * the legacy DeletionGuardTest.php cases.
 */

export interface DeletionGuardOptions {
  /** Maximum plausible share of terminated entries (0..1). Default 0.5. */
  maxDeletedRatio?: number
  /**
   * Below this active-set size, the ratio check is skipped entirely (small
   * datasets fluctuate normally). Default 5.
   */
  minAbsoluteThreshold?: number
}

/**
 * @param totalActiveBefore number of active entries before the import
 * @param wouldDeleteCount number of entries that would be marked "deleted"
 * @returns true if the deletion is safe to carry out
 */
export function isDeletionSafe(
  totalActiveBefore: number,
  wouldDeleteCount: number,
  options: DeletionGuardOptions = {},
): boolean {
  const { maxDeletedRatio = 0.5, minAbsoluteThreshold = 5 } = options

  if (wouldDeleteCount <= 0) {
    return true
  }

  if (totalActiveBefore <= minAbsoluteThreshold) {
    return true
  }

  const ratio = wouldDeleteCount / totalActiveBefore
  return ratio <= maxDeletedRatio
}

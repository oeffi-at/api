// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Classifies a line name into a mode (Verkehrsmittel) id via each mode's
 * `wl_name_pattern` regex — port of legacy's `line_type.name_pattern`
 * auto-classification. Modes without a
 * pattern (e.g. `oebb`) are never auto-matched — assigning them requires
 * provider-specific logic outside this generic classifier.
 *
 * Pure function — see mode-classifier.test.ts.
 */

export interface ModeCandidate {
  id: number
  namePattern: string | null
}

/**
 * @param candidates tried in the given order — pass them sorted by
 *        `sort_order` (as seeded, see the Phase 2 migration) for a stable,
 *        predictable match when patterns could theoretically overlap.
 * @returns the first matching mode's id, or null if none match (never guessed).
 */
export function classifyLineMode(lineName: string, candidates: ModeCandidate[]): number | null {
  for (const candidate of candidates) {
    if (!candidate.namePattern) {
      continue
    }
    let regex: RegExp
    try {
      regex = new RegExp(candidate.namePattern)
    } catch {
      continue
    }
    if (regex.test(lineName)) {
      return candidate.id
    }
  }
  return null
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Classifies a disruption into a machine-readable `kind`, mirroring the
 * frontend-facing distinction the legacy PHP backend derives on every read
 * via `libs/Classification/DisruptionKindClassifier.php`. Ported 1:1 except that here it runs once at import
 * normalization time and the result is stored (see ADR-0003), not
 * recomputed per request.
 *
 * Pure, DB-independent function so it stays fixture-testable — see
 * kind-classifier.test.ts, ported from the legacy
 * DisruptionKindClassifierTest.php cases.
 */

export const DISRUPTION_KIND = {
  DISRUPTION: 'disruption',
  CONSTRUCTION: 'construction',
  ELEVATOR: 'elevator',
} as const

export type DisruptionKind = (typeof DISRUPTION_KIND)[keyof typeof DISRUPTION_KIND]

/**
 * Bumped whenever the import-time classification rules change — covers not
 * just classifyDisruptionKind but also classifyStopChange (stop-change-
 * classifier.ts), so already-stored `kind`/`is_stop_change` values can be
 * identified as stale and selectively reclassified via a CLI job (see
 * ADR-0003, extended in ADR-0014). Bumped to 2 when is_stop_change was
 * introduced (ADR-0014). Bumped to 3 when classifyStopChange's action
 * pattern was widened to cover stop *renamings*, not just
 * closures/relocations (ADR-0016). Bumped to 4 when the construction-title
 * pattern was decoupled from category 13296 (ADR-0017) — WL's real-time
 * feed assigns the same short-disruption category to both roadwork
 * closures and e.g. rescue-operation blockages, so category alone
 * misclassified titled-as-"Bauarbeiten" entries as acute.
 */
export const CLASSIFIER_VERSION = 4

const ELEVATOR_CATEGORY_IDS = new Set([-1, 1, 9701])
/**
 * -2 is ÖBB's synthetic "baustelle" category (providers/oebb/mapping.ts,
 * docs/adr/0009-oebb-category-and-state-mapping.md) — not from a Wiener
 * Linien feed, same cross-provider-synthetic-id pattern already used by
 * -1 above (aufzugsservice, also not WL-feed-driven).
 */
const CONSTRUCTION_CATEGORY_IDS = new Set([99, -2])
const LONG_DISRUPTION_CATEGORY_ID = 2

/**
 * Unambiguous construction phrasing that overrides the feed category
 * (ADR-0017) — deliberately narrower than the former /rbeiten/, which also
 * matched genuinely acute wording from the real-time feed (e.g.
 * "Aufräumarbeiten"/"Bergungsarbeiten" after an incident). Extend only
 * when real examples show up in the data — same discipline as
 * STOP_CHANGE_ACTION_PATTERN (ADR-0014 §2).
 */
const CONSTRUCTION_TITLE_PATTERN = /(bau|gleis)arbeiten|baustelle/i

/**
 * @param categoryId category.id (categories.id in the canonical schema)
 * @param title disruption title
 * @param resumeTimeSeconds unix seconds of the planned resumption, if known
 */
export function classifyDisruptionKind(
  categoryId: number,
  title: string,
  resumeTimeSeconds: number | null,
): DisruptionKind {
  if (ELEVATOR_CATEGORY_IDS.has(categoryId)) {
    return DISRUPTION_KIND.ELEVATOR
  }

  if (CONSTRUCTION_CATEGORY_IDS.has(categoryId)) {
    return DISRUPTION_KIND.CONSTRUCTION
  }

  if (categoryId === LONG_DISRUPTION_CATEGORY_ID && resumeTimeSeconds === null) {
    return DISRUPTION_KIND.CONSTRUCTION
  }

  // Not category-gated (ADR-0017): the real-time feed uses the same
  // category for construction closures and unrelated acute blockages, so
  // the title is the only reliable signal here.
  if (CONSTRUCTION_TITLE_PATTERN.test(title)) {
    return DISRUPTION_KIND.CONSTRUCTION
  }

  return DISRUPTION_KIND.DISRUPTION
}

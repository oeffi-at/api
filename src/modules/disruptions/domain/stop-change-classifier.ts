// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Classifies whether a disruption's title indicates a permanent stop
 * relocation, closure, or renaming ("Haltestelle ... verlegt"/"Haltestelle
 * ... aufgelassen"/"... Umbenennung einer Haltestelle") rather than a
 * routine service disruption or a temporary construction-related service
 * pause. No legacy equivalent — this is genuinely new classification, not
 * a port (see docs/adr/0014).
 *
 * Deliberately narrow: requires "Haltestelle" AND at least one of
 * "aufgelassen"/"verlegt"/"umbenannt"/"umbenennung" to co-occur in the
 * title. Verified against production data (2026-08-23): matches exactly
 * the disruptions that are real stop relocations/closures; explicitly does
 * NOT match "Kein Betrieb"-only titles (temporary construction-related
 * service pauses, not stop changes — see ADR-0014's Alternativen section
 * for why those were excluded).
 *
 * "umbenannt"/"umbenennung" added in ADR-0016, resolving the open question
 * ADR-0014 §2 deliberately left unanswered ("eine spätere Erweiterung
 * sollte erst erfolgen, wenn echte Beispiele dafür in den Daten
 * auftauchen") — "D, 1, 2, 46, 49, 71, …: Umbenennung einer Haltestelle"
 * was the first real one (production, 2026-08-30). Bumped
 * CLASSIFIER_VERSION (kind-classifier.ts) so already-stored rows can be
 * selectively reclassified, see cli/reclassify-disruptions.ts.
 *
 * Pure, DB-independent — see stop-change-classifier.test.ts.
 */

const STOP_KEYWORD_PATTERN = /haltestelle/i
const STOP_CHANGE_ACTION_PATTERN = /aufgelassen|verlegt|umbenannt|umbenennung/i

export function classifyStopChange(title: string): boolean {
  return STOP_KEYWORD_PATTERN.test(title) && STOP_CHANGE_ACTION_PATTERN.test(title)
}

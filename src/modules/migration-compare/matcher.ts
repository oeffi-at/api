// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { ComparableDisruption } from './comparable-disruption.js'

/**
 * Heuristic matching, not exact-id matching: no live legacy-id ↔ v1-slug
 * correlation is assumed (`disruption_redirects`, ADR-0007). Matches on title + a minute-bucketed start time
 * instead — both systems copy the WL/ÖBB feed's title through unchanged,
 * so an exact string match is expected for genuinely corresponding items.
 *
 * Once `disruption_redirects` is populated for real, a follow-up task
 * could add an exact-id matching mode as a stronger alternative — not
 * done here, no real data exists yet to build or test it against.
 */
function matchKey(d: ComparableDisruption): string {
  const bucket = d.startTimeEpoch === null ? 'null' : Math.floor(d.startTimeEpoch / 60)
  return `${d.title.toLowerCase()}|${bucket}`
}

export interface MatchResult {
  matched: Array<{ legacy: ComparableDisruption; v1: ComparableDisruption }>
  unmatchedLegacy: ComparableDisruption[]
  unmatchedV1: ComparableDisruption[]
}

export function matchDisruptions(
  legacy: ComparableDisruption[],
  v1: ComparableDisruption[],
): MatchResult {
  const v1ByKey = new Map<string, ComparableDisruption[]>()
  for (const d of v1) {
    const key = matchKey(d)
    const bucket = v1ByKey.get(key) ?? []
    bucket.push(d)
    v1ByKey.set(key, bucket)
  }

  const matched: MatchResult['matched'] = []
  const unmatchedLegacy: ComparableDisruption[] = []

  for (const legacyDisruption of legacy) {
    const key = matchKey(legacyDisruption)
    const candidates = v1ByKey.get(key)
    const v1Disruption = candidates?.shift()
    if (v1Disruption) {
      matched.push({ legacy: legacyDisruption, v1: v1Disruption })
    } else {
      unmatchedLegacy.push(legacyDisruption)
    }
  }

  const unmatchedV1 = [...v1ByKey.values()].flat()

  return { matched, unmatchedLegacy, unmatchedV1 }
}

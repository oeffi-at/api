// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Derives how precisely a disruption's location is known. Port of
 * `DisruptionRepository::enrichWithLocations` and ADR-0004: renames legacy's `station`→`stop`, `none`→`unknown`
 * for consistency with the canonical Stop entity and the frontend's
 * existing `unknown` naming.
 *
 * Only `stop`, `line`, and `unknown` are actually producible by any
 * provider today. `coordinates` and `area` are reserved for future
 * providers that supply raw geometry or area-level impacts (ADR-0004) —
 * this module never returns them; they exist only so downstream
 * consumers (the API schema) can already model them.
 *
 * The Wiener Linien import in Phase 2 has no static stop/coordinate data
 * (deferred to Phase 5 — see ADR-0004 and
 * ADR-0011), so it always calls this with an empty `stops`
 * list; the function stays fully general so it needs no change when
 * Phase 5 lands.
 *
 * The one invariant that matters here, carried over as a mandatory rule
 * (not just a convention): never invent coordinates. This module only
 * ever echoes back stops the caller already resolved — it has no way to
 * fabricate one, by construction (see location-precision.test.ts, ported
 * from the legacy DisruptionLocationsTest.php cases).
 */

export type LocationPrecision = 'stop' | 'line' | 'coordinates' | 'area' | 'unknown'

export interface StopLocation {
  stopId: string
  name: string
  lat: number
  lon: number
}

/**
 * Deduplicates stop locations by stop id (a disruption can reference the
 * same stop via multiple platforms) and sorts by name — mirrors legacy's
 * `usort(...) by name`.
 */
export function dedupeStops(stops: StopLocation[]): StopLocation[] {
  const byId = new Map<string, StopLocation>()
  for (const stop of stops) {
    byId.set(stop.stopId, stop)
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * @param stops already-resolved, deduplicated stop locations (empty if none known)
 * @param hasKnownLine whether at least one line impact is known
 */
export function deriveLocationPrecision(
  stops: StopLocation[],
  hasKnownLine: boolean,
): LocationPrecision {
  if (stops.length > 0) {
    return 'stop'
  }
  if (hasKnownLine) {
    return 'line'
  }
  return 'unknown'
}

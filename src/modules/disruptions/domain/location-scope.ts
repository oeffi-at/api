// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Public, provider-neutral location scope for a disruption (ADR-0027) —
 * derived from Wiener-Linien-specific `provider_meta.relatedStops` (RBL
 * numbers) resolved against `monitor_platforms`/`monitor_stations`
 * (ADR-0023's existing correlation), but never exposing the raw RBLs
 * themselves. Pure function: the caller resolves RBLs → stations (a DB
 * round trip) and passes in only the resolved rows for this one
 * disruption's own `relatedStopRbls`.
 */

export type LocationScope = 'line' | 'stations' | 'unresolved'

export interface AffectedStation {
  stationId: number
  name: string
  directions: string[]
}

export interface ResolvedRbl {
  stationId: number
  name: string
  direction: string
}

export interface LocationScopeResult {
  locationScope: LocationScope
  affectedStations: AffectedStation[]
}

/**
 * @param relatedStopRbls This disruption's own `provider_meta.relatedStops`
 *   (empty/absent for a genuinely line-wide message).
 * @param resolved The subset of those RBLs that resolved to a current
 *   `monitor_platforms` row (already filtered to this disruption's RBLs by
 *   the caller — see `disruptions.route.ts`'s batched resolution).
 */
export function classifyLocationScope(
  relatedStopRbls: number[],
  resolved: ResolvedRbl[],
): LocationScopeResult {
  if (relatedStopRbls.length === 0) {
    return { locationScope: 'line', affectedStations: [] }
  }
  if (resolved.length === 0) {
    return { locationScope: 'unresolved', affectedStations: [] }
  }

  // Group by station: several platform RBLs (e.g. both directions'
  // platforms at one stop) can resolve to the same station_id. A direction
  // is only ever added when a resolved platform actually carried it — never
  // assume a station is affected in a direction just because it serves
  // that direction in general (a report review requirement: a disruption
  // naming one platform's RBL must not mark the same station affected in
  // both desktop direction panels).
  const byStation = new Map<number, AffectedStation>()
  for (const r of resolved) {
    const existing = byStation.get(r.stationId)
    if (existing) {
      if (!existing.directions.includes(r.direction)) existing.directions.push(r.direction)
    } else {
      byStation.set(r.stationId, {
        stationId: r.stationId,
        name: r.name,
        directions: [r.direction],
      })
    }
  }

  return { locationScope: 'stations', affectedStations: [...byStation.values()] }
}

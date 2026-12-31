// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Welche Störungen eine Fahrt einer Verbindung betreffen (ADR-0056, T3).
 *
 * Reine Funktion auf der öffentlichen Form der Störung, damit dieselbe
 * Ortsauflösung (ADR-0027) gilt wie auf Haltestellen- und Linienseiten.
 * Zugeordnet wird nur, was sicher passt; im Zweifel bleibt die Fahrt ohne
 * Hinweis (fail closed):
 *
 * - Die Störung nennt die Linie der Fahrt (`impacts[].line`).
 * - Ort: linienweit (`location_scope: line`) oder eine betroffene Haltestelle
 *   liegt auf der Fahrt (Einstieg, Zwischenhalt, Ausstieg). `unresolved`
 *   wird nie zugeordnet, weil der Ort unbekannt ist.
 * - Aufzüge nur an Einstieg und Ausstieg (dort steigt man um oder aus);
 *   ein Aufzug ohne Haltestelle ist eine Datenlücke, nicht linienweit
 *   (wie `stationScopePredicate`).
 * - Zeit: die Störung gilt während der Fahrt. Beginn nach der Ankunft oder
 *   Ende vor der Abfahrt fällt weg. Bei einer Aufzugsstörung sagen die Zeiten
 *   nichts (Reparaturfenster), bei einer Aufzugswartung gilt das Fenster.
 * - Kampagnen (ADR-0050) sind keine Störungen.
 */

export interface MatchableDisruption {
  id: string
  kind: 'disruption' | 'construction' | 'elevator'
  is_campaign: boolean
  elevator_notice: 'maintenance' | 'outage' | null
  start_time: string | null
  end_time: string | null
  effective_end_time: string | null
  impacts: { line: string | null }[]
  location_scope: 'line' | 'stations' | 'unresolved'
  affected_stations: { station_id: number }[]
}

export interface MatchableLeg {
  line: string
  /** Abfahrt und Ankunft der Fahrt, ISO 8601. */
  departure: string
  arrival: string
  /** Unsere Haltestellen-IDs; `null`, wo ein Halt keiner Haltestelle zugeordnet ist. */
  boardingStationId: number | null
  alightingStationId: number | null
  intermediateStationIds: (number | null)[]
}

function parseTime(value: string | null): number | null {
  if (value === null) return null
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? null : ms
}

function overlapsLeg(disruption: MatchableDisruption, leg: MatchableLeg): boolean {
  const departure = Date.parse(leg.departure)
  const arrival = Date.parse(leg.arrival)
  const start = parseTime(disruption.start_time)
  let end: number | null
  if (disruption.kind === 'elevator') {
    if (disruption.elevator_notice !== 'maintenance') return true
    end = parseTime(disruption.end_time)
  } else {
    end = parseTime(disruption.effective_end_time)
  }
  if (start !== null && start > arrival) return false
  if (end !== null && end < departure) return false
  return true
}

function concernsStations(disruption: MatchableDisruption, leg: MatchableLeg): boolean {
  if (disruption.location_scope === 'unresolved') return false
  if (disruption.location_scope === 'line') return disruption.kind !== 'elevator'
  const stops =
    disruption.kind === 'elevator'
      ? [leg.boardingStationId, leg.alightingStationId]
      : [leg.boardingStationId, ...leg.intermediateStationIds, leg.alightingStationId]
  const onLeg = new Set(stops.filter((id): id is number => id !== null))
  return disruption.affected_stations.some((station) => onLeg.has(station.station_id))
}

/** IDs der Störungen, die diese Fahrt betreffen, in der Reihenfolge von `disruptions`. */
export function disruptionsForLeg(
  leg: MatchableLeg,
  disruptions: readonly MatchableDisruption[],
): string[] {
  return disruptions
    .filter(
      (disruption) =>
        !disruption.is_campaign &&
        disruption.impacts.some((impact) => impact.line === leg.line) &&
        concernsStations(disruption, leg) &&
        overlapsLeg(disruption, leg),
    )
    .map((disruption) => disruption.id)
}

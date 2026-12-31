// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Provider-unabhängiges Modell einer Verbindung (Routenplanung, ADR-0056).
 *
 * Eine Verbindung besteht aus Teilstrecken: Fahrten mit einem Verkehrsmittel
 * und Fußwegen. Zeiten sind Instants als ISO 8601 mit Wiener Offset, wie bei
 * `/v1/stations/{id}/timetable`. `timeReal` gibt es nur, wenn die Quelle
 * ausdrücklich Echtzeit meldet, nie als Kopie der Sollzeit.
 */

/** Ein Halt, so wie die Quelle ihn nennt, mit den Schlüsseln für unsere Haltestellen. */
export interface JourneyPlace {
  name: string
  /**
   * WL-DIVA der Haltestelle (`60201198`), wenn der Halt eine Haltestelle
   * ist. Null für Adressen und Koordinaten. Darüber verbindet die API den
   * Halt mit `monitor_stations` (DIVA = 60200000 + Nummer der DHID).
   */
  diva: string | null
  /** Österreichische DHID der Haltestelle (`at:49:1198`), wenn vorhanden. */
  dhid: string | null
  lat: number | null
  lon: number | null
  /** Steig oder Gleis, wie es am Halt angeschrieben ist (`2`, `J`, `6C-D`). */
  platform: string | null
}

export interface JourneyStopTime {
  timePlanned: string
  timeReal: string | null
}

export interface JourneyIntermediateStop {
  place: JourneyPlace
  arrival: JourneyStopTime | null
  departure: JourneyStopTime | null
}

export interface TransitLeg {
  kind: 'transit'
  /** Liniennamen wie im Abfahrtsmonitor (`U1`, `18`, `S7`, `WLB`). */
  line: string
  /** `modes.slug` (`u_bahn`, `tram`, `s_bahn`, …) oder null, wenn keiner passt. */
  mode: string | null
  /** `operators.slug` (`wiener-linien`, `oebb`) oder null für andere Betreiber. */
  operator: string | null
  /** Klartext des Betreibers laut Quelle, auch wenn wir ihn nicht kennen. */
  operatorName: string | null
  towards: string | null
  from: JourneyPlace
  to: JourneyPlace
  departure: JourneyStopTime
  arrival: JourneyStopTime
  /** Halte zwischen Ein- und Ausstieg, ohne diese beiden. */
  intermediateStops: JourneyIntermediateStop[]
}

export interface WalkLeg {
  kind: 'walk'
  from: JourneyPlace
  to: JourneyPlace
  departure: JourneyStopTime
  arrival: JourneyStopTime
  durationMinutes: number
}

export type JourneyLeg = TransitLeg | WalkLeg

export interface Journey {
  departure: JourneyStopTime
  arrival: JourneyStopTime
  durationMinutes: number
  /** Anzahl der Umstiege zwischen Fahrten (Fußwege zählen nicht). */
  transfers: number
  legs: JourneyLeg[]
}

/** Start oder Ziel einer Suche. */
export type JourneyEndpoint =
  { kind: 'station'; diva: string } | { kind: 'coordinate'; lat: number; lon: number }

export interface JourneyQuery {
  from: JourneyEndpoint
  to: JourneyEndpoint
  /** Gewünschte Abfahrts- bzw. Ankunftszeit. */
  time: Date
  arriveBy: boolean
}

export type JourneyPlanResult =
  | { ok: true; journeys: Journey[] }
  /** Die Quelle kennt Start oder Ziel nicht. */
  | { ok: false; reason: 'unknown_place' }
  /** Die Quelle ist nicht erreichbar oder antwortet unlesbar. */
  | { ok: false; reason: 'unavailable' }

/**
 * Capability „Verbindungen suchen“ (ADR-0002: klein, im konsumierenden
 * Modul definiert). Erster und einziger Anbieter: das Open-Data-Routing der
 * Wiener Linien (`providers/wiener-linien/routing-client.ts`).
 */
export interface JourneyPlanner {
  plan(query: JourneyQuery): Promise<JourneyPlanResult>
}

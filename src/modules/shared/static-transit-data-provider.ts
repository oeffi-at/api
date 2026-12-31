// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * StaticTransitDataProvider capability (docs/ARCHITECTURE.md §4). Lives in modules/shared, not modules/stops or
 * modules/lines specifically — ADR-0002 point 1: "StaticTransitDataProvider
 * wird von modules/lines, modules/stops und indirekt modules/map
 * konsumiert; ohne gemeinsames Zuhause würde entweder ein Modul den Port
 * künstlich 'besitzen' oder er würde dupliziert." Wiener Linien is the
 * first (and, per docs/ARCHITECTURE.md §4's provider capability table,
 * the only Phase 2+ planned) implementer, alongside its DisruptionProvider
 * capability — same provider, two small capabilities, not one large
 * interface (see docs/adr/0011-static-data-scope-and-map-endpoint.md).
 */

export interface RawStopEntry {
  /** The source's own id for this stop (WFS feature `OBJECTID`) — despite the name, NOT stable across upstream dataset reloads (see modules/stops/stop-reconciliation.ts and ADR-0011's Nachtraege), so matching falls back to coordinate+name when it changes rather than trusting it alone. */
  externalId: string
  name: string
  shortName: string | null
  lat: number
  lon: number
  /** Line names serving this stop, as given by the source — resolved to `lines` rows by name (see modules/lines/lines-repository.ts's upsertLineByName), same auto-vivification path the real-time disruption import already uses. */
  lineNames: string[]
}

export interface RawLineGeometryEntry {
  lineName: string
  /** One path (an ordered list of [lon, lat] pairs) per source geometry feature naming this line — a line typically has many, aggregated into one MultiLineString at persistence time (see modules/lines/lines-repository.ts's upsertLineGeometry). */
  path: [number, number][]
}

export interface StaticTransitDataBatch {
  stops: RawStopEntry[]
  lineGeometries: RawLineGeometryEntry[]
}

export interface StaticTransitDataProvider {
  readonly providerId: string
  /**
   * @returns the full static dataset, or `null` if any required source is
   *          unreachable/malformed — fail-closed: a partial fetch (e.g.
   *          stops succeeded but line geometry failed) must never persist
   *          a half-updated dataset, mirroring legacy's
   *          abort_static_import() on any single source failure.
   */
  fetchStaticData(): Promise<StaticTransitDataBatch | null>
}

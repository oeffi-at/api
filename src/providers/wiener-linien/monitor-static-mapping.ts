// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { parse } from 'csv-parse/sync'

import { canonicalWlLineName } from './line-name.js'

/**
 * Pure CSV → canonical mapping for the Abfahrtsmonitor stop/platform/line
 * directory (ADR-0013, commissioned
 * 2026-08-17, WL-only). Sourced from Wiener Linien's own actively-maintained
 * OGD directory (`wienerlinien.at/ogd_realtime/doku/ogd/`, updated daily —
 * see docs/adr/0033-wl-ogd-source-migration.md), not
 * `data.wien.gv.at/csv/wienerlinien-ogd-*.csv` (ADR-0013's original source,
 * frozen since 2020-01-10 per that host's own `wienerlinien-ogd-version.csv`).
 *
 * Five CSVs now, not three — the current source splits what the old
 * `haltestellen.csv`/`steige.csv` pair used to carry across differently
 * shaped files:
 *
 * - `haltestellen.csv` (`DIVA;PlatformText;Municipality;MunicipalityID;
 *   Longitude;Latitude`) — one row per DIVA-level station group (this is
 *   the true Wiener-Linien "one logical station" identity; the old source's
 *   `HALTESTELLEN_ID` was a finer, less correct subdivision of it).
 * - `haltepunkte.csv` (`StopID;DIVA;StopText;Municipality;MunicipalityID;
 *   Longitude;Latitude`) — one row per queryable stop point. `StopID` is
 *   empirically the exact same numbering space as the legacy
 *   `RBL_NUMMER` (verified live against real, currently-served stops, e.g.
 *   Stephansplatz `StopID`/`rbl` 4111 — see the ADR); it is what
 *   `WL_MONITOR_REALTIME_BASE_URL` is queried by.
 * - `steige.csv` (`StopID;Platform`) — just the boarding-point letter now;
 *   the line/direction/order assignment that used to live here moved to:
 * - `fahrwegverlaeufe.csv` (`LineID;PatternID;StopSeqCount;StopID;
 *   Direction`) — one row per (line, route pattern, stop). A stop can be
 *   visited by several patterns of the same line in the same direction
 *   (branches/short workings). PatternID and StopSeqCount are both retained
 *   so those independently ordered routes do not become one contradictory
 *   sequence.
 * - `linien.csv` (`LineID;LineText;SortingHelp;Realtime;MeansOfTransport`)
 *   — only used to resolve `LineID` to a display name at import time, same
 *   as before.
 */

export interface RawMonitorStation {
  diva: number
  name: string
  municipality: string
  lat: number
  lon: number
}

export interface RawMonitorPlatform {
  /** Wiener Linien's StopID — same numbering space as the legacy RBL (see module doc). */
  rbl: number
  /** The DIVA-level station (RawMonitorStation.diva) this stop point belongs to. */
  diva: number
  lineId: string
  /** Route-pattern identity; sequences from different patterns must never be merged. */
  patternId: string
  direction: string
  sortOrder: number
  platformLabel: string | null
  lat: number
  lon: number
}

export interface MonitorStaticBatch {
  stations: RawMonitorStation[]
  /** Route-pattern rows whose StopID resolved to a known stop point AND whose station (DIVA) is known — orphans of either kind are dropped, never persisted with a dangling FK (see mapMonitorStaticBatch). */
  platforms: Array<RawMonitorPlatform & { lineName: string }>
}

/**
 * Numeric form of `RawMonitorPlatform.lineId` (fahrwegverlaeufe.csv's
 * `LineID`) for persistence — see docs/adr/0025-monitor-line-route.md. A
 * non-numeric id would mean the source itself changed shape; that's a
 * batch-level problem, not something to silently coerce to a made-up value.
 */
export function toWlLineId(lineId: string): number {
  const parsed = Number(lineId)
  if (!Number.isFinite(parsed)) {
    throw new Error(`monitor static import: non-numeric LineID "${lineId}"`)
  }
  return parsed
}

interface StationRow {
  DIVA: string
  PlatformText: string
  Municipality: string
  MunicipalityID: string
  Longitude: string
  Latitude: string
}

interface StopPointRow {
  StopID: string
  DIVA: string
  StopText: string
  Municipality: string
  MunicipalityID: string
  Longitude: string
  Latitude: string
}

interface PlatformLabelRow {
  StopID: string
  Platform: string
}

interface LineRow {
  LineID: string
  LineText: string
  SortingHelp: string
  Realtime: string
  MeansOfTransport: string
}

interface RoutePatternRow {
  LineID: string
  PatternID: string
  StopSeqCount: string
  StopID: string
  Direction: string
}

function parseCsv<T>(csv: string, allowMissingTrailingColumns = false): T[] {
  return parse(csv, {
    delimiter: ';',
    columns: true,
    skip_empty_lines: true,
    trim: true,
    // Route rows may omit their final Direction value, but accepting extra
    // fields would also hide an upstream schema change. Relax only the
    // documented "fewer columns" case rather than all column-count errors.
    relax_column_count_less: allowMissingTrailingColumns,
  }) as T[]
}

export function parseMonitorStationsCsv(csv: string): RawMonitorStation[] {
  const rows = parseCsv<StationRow>(csv)
  return rows.map((row) => ({
    diva: Number(row.DIVA),
    name: row.PlatformText,
    municipality: row.Municipality,
    lat: Number(row.Latitude),
    lon: Number(row.Longitude),
  }))
}

export interface RawMonitorStopPoint {
  stopId: string
  diva: number
  lat: number
  lon: number
}

export function parseMonitorStopPointsCsv(csv: string): RawMonitorStopPoint[] {
  const rows = parseCsv<StopPointRow>(csv)
  return rows.map((row) => ({
    stopId: row.StopID,
    diva: Number(row.DIVA),
    lat: Number(row.Latitude),
    lon: Number(row.Longitude),
  }))
}

/** StopID -> Platform (boarding-point letter, e.g. "B"). */
export function parseMonitorPlatformLabelsCsv(csv: string): Map<string, string> {
  const rows = parseCsv<PlatformLabelRow>(csv)
  return new Map(rows.map((row) => [row.StopID, row.Platform]))
}

/** LineID -> LineText (line display name, e.g. "77A"; aliases canonicalised, see line-name.ts). */
export function parseMonitorLinesCsv(csv: string): Map<string, string> {
  const rows = parseCsv<LineRow>(csv)
  return new Map(rows.map((row) => [row.LineID, canonicalWlLineName(row.LineText)]))
}

export interface RawRoutePattern {
  lineId: string
  patternId: string
  stopSeqCount: number
  stopId: string
  direction: string
}

export function parseMonitorRoutePatternsCsv(csv: string): RawRoutePattern[] {
  // Real, live `fahrwegverlaeufe.csv` rows can end without a trailing
  // `Direction` field at all (verified live 2026-09-19, e.g.
  // "301;1;1;4134"). Relax missing trailing columns for this source alone;
  // extra columns still fail as an unexpected schema change. The other
  // four files remain strict so truncated coordinates and identifiers fail
  // the batch instead of being silently converted to invalid values.
  const rows = parseCsv<RoutePatternRow>(csv, true)
  return rows.map((row) => ({
    lineId: row.LineID,
    patternId: row.PatternID,
    stopSeqCount: Number(row.StopSeqCount),
    stopId: row.StopID,
    // A trailing Direction field can be missing entirely on a real row (see
    // the parser note above) — `undefined` becomes an honest
    // empty string, not a guessed direction.
    direction: row.Direction ?? '',
  }))
}

/**
 * Combines the five parsed sources: dedupes exact-duplicate route-pattern
 * rows, then resolves each survivor to its stop point, station, platform
 * label and line name. A route-pattern row whose StopID isn't a known stop
 * point, or whose stop point's DIVA isn't a known station, is dropped
 * (real-world data-quality edge case, not treated as fatal for the whole
 * batch — mirrors the ÖBB/WL disruption adapters' per-item skip-not-fail
 * philosophy). A LineID missing from linien.csv gets a placeholder name
 * rather than being persisted with an invented one.
 */
export function mapMonitorStaticBatch(
  stationsCsv: string,
  stopPointsCsv: string,
  platformLabelsCsv: string,
  linesCsv: string,
  routePatternsCsv: string,
): MonitorStaticBatch {
  const stations = parseMonitorStationsCsv(stationsCsv)
  const stationDivas = new Set(stations.map((s) => s.diva))

  const stopPointsById = new Map(
    parseMonitorStopPointsCsv(stopPointsCsv).map((stopPoint) => [stopPoint.stopId, stopPoint]),
  )
  const platformLabelsByStopId = parseMonitorPlatformLabelsCsv(platformLabelsCsv)
  const lineNamesById = parseMonitorLinesCsv(linesCsv)
  const routePatterns = parseMonitorRoutePatternsCsv(routePatternsCsv)

  // Different route patterns (branches/short workings) of the same line can
  // legitimately visit the same stop in the same direction at a genuinely
  // different position (their own, independent StopSeqCount) — including a
  // ring line revisiting one physical stop twice within a single pattern
  // (see docs/adr/0025-monitor-line-route.md's audit: 51 real (line,
  // direction) groups already have the same RBL at two different
  // sort_order values under the old source too). Collapsing to "the
  // smallest StopSeqCount per (stop, line, direction)" would silently
  // discard those real, distinct visits and can mix stops from unrelated
  // patterns into one sequence. Dedupe
  // only rows that are exact duplicates within the same PatternID. Even
  // identical trunk positions from different patterns remain independent:
  // PatternID is the source-provided identity of a complete route variant.
  const seenKeys = new Set<string>()
  const dedupedPatterns: RawRoutePattern[] = []
  for (const pattern of routePatterns) {
    const key = `${pattern.patternId}\u0000${pattern.stopId}\u0000${pattern.lineId}\u0000${pattern.direction}\u0000${pattern.stopSeqCount}`
    if (seenKeys.has(key)) {
      continue
    }
    seenKeys.add(key)
    dedupedPatterns.push(pattern)
  }

  const platforms: MonitorStaticBatch['platforms'] = []
  for (const pattern of dedupedPatterns) {
    const stopPoint = stopPointsById.get(pattern.stopId)
    if (!stopPoint || !stationDivas.has(stopPoint.diva)) {
      continue
    }
    const lineName = lineNamesById.get(pattern.lineId) ?? `Linie ${pattern.lineId}`
    platforms.push({
      rbl: Number(pattern.stopId),
      diva: stopPoint.diva,
      lineId: pattern.lineId,
      patternId: pattern.patternId,
      direction: pattern.direction,
      sortOrder: pattern.stopSeqCount,
      platformLabel: platformLabelsByStopId.get(pattern.stopId) ?? null,
      lat: stopPoint.lat,
      lon: stopPoint.lon,
      lineName,
    })
  }

  return { stations, platforms }
}

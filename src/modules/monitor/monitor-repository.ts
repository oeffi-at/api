// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely, Transaction } from 'kysely'

import type { DB } from '../../platform/database/types.js'
import {
  normalizedSqlText,
  STATION_SEARCH_GENERIC_MUNICIPALITY,
  stationSearchWords,
} from './station-search.js'
import { buildLineRoute } from './domain/line-route-builder.js'
import type {
  LineRouteDirection,
  LineRoutePlatformRow,
  LineRouteVariant,
} from './domain/line-route-builder.js'

/**
 * Persistence for the Abfahrtsmonitor stop directory (ADR-0013,
 * commissioned 2026-08-17). Same
 * upsert-by-stable-source-id / soft-delete-retirement shape as
 * modules/stops/stops-repository.ts (Phase 5, module 3) — plain lat/lon
 * columns here rather than PostGIS geometry, since this directory only
 * ever needs point lookup/search, never spatial queries (see
 * docs/adr/0013-monitor-stop-identity.md).
 */

/** Region slug of Vienna (table `regions`, ADR-0057). */
export const WIEN_REGION = 'wien'

/**
 * Limits a query on `monitor_stations` to one region (ADR-0057, Task 4d).
 * Until the API knows regions (Task 6), every public read uses `wien`, so
 * stations of other regions in the table change no answer.
 */
export function stationInRegion(region: string = WIEN_REGION) {
  return sql<boolean>`exists (
    select 1 from station_regions
    where station_regions.station_id = monitor_stations.id
      and station_regions.region = ${region}
  )`
}

/** `monitor_stations.source` of the Wiener Linien directory (ADR-0057). */
export const WIENER_LINIEN_STATION_SOURCE = 'wiener_linien'

export interface UpsertMonitorStationInput {
  id: number
  diva: number
  name: string
  municipality: string
  lat: number
  lon: number
}

/**
 * Writes a station of the Wiener Linien directory. Every such station belongs
 * to the region `wien` (ADR-0057), including the Badner-Bahn stations in
 * Lower Austria, because they are on the Vienna pages.
 */
export async function upsertMonitorStation(
  db: Kysely<DB> | Transaction<DB>,
  input: UpsertMonitorStationInput,
): Promise<void> {
  await db
    .insertInto('monitor_stations')
    .values({ ...input, deleted: false, source: WIENER_LINIEN_STATION_SOURCE })
    .onConflict((oc) =>
      oc.column('id').doUpdateSet({
        diva: input.diva,
        name: input.name,
        municipality: input.municipality,
        lat: input.lat,
        lon: input.lon,
        deleted: false,
        source: WIENER_LINIEN_STATION_SOURCE,
      }),
    )
    .execute()
  await db
    .insertInto('station_regions')
    .values({ station_id: input.id, region: WIEN_REGION })
    .onConflict((oc) => oc.doNothing())
    .execute()
}

/**
 * Active stations of one source (ADR-0057): every import retires and guards
 * only its own rows, so stations of another source never count as missing.
 */
export async function listActiveMonitorStationIds(
  db: Kysely<DB> | Transaction<DB>,
  source: string,
): Promise<Set<number>> {
  const rows = await db
    // region-guard: Import, filtert nach Quelle
    .selectFrom('monitor_stations')
    .select('id')
    .where('deleted', '=', false)
    .where('source', '=', source)
    .execute()
  return new Set(rows.map((r) => r.id))
}

/** Divas whose editorial visibility choice must survive a source-id cutover. */
export async function listManuallyHiddenMonitorStationDivas(
  db: Kysely<DB> | Transaction<DB>,
): Promise<Set<number>> {
  const rows = await db
    // region-guard: Import, Sichtbarkeit eigener Halte
    .selectFrom('monitor_stations')
    .select('diva')
    .where('deleted', '=', false)
    .where('manually_hidden', '=', true)
    .execute()
  return new Set(rows.map((row) => row.diva))
}

/** Binds `ids` as a single array parameter (`= ANY(...)`), not one bound parameter per id — see stops-repository.ts's markStopsDeleted. */
export async function markMonitorStationsDeleted(
  db: Kysely<DB> | Transaction<DB>,
  ids: number[],
): Promise<void> {
  if (ids.length === 0) return
  await db
    .updateTable('monitor_stations')
    .set({ deleted: true })
    .where(sql<boolean>`id = any(${ids}::int[])`)
    .execute()
}

export interface UpsertMonitorPlatformInput {
  stationId: number
  /** Wiener Linien's StopID — same numbering space as the legacy RBL (see monitor-static-mapping.ts's module doc). */
  rbl: number
  lineName: string
  direction: string
  sortOrder: number
  platformLabel: string | null
  /** Wiener Linien's LineID — see docs/adr/0025-monitor-line-route.md. */
  wlLineId: number
  patternId: string
  lat: number
  lon: number
}

/**
 * `id` is no longer caller-supplied (see migration
 * 20260919130000_monitor_platforms_stop_identity.ts and
 * docs/adr/0033-wl-ogd-source-migration.md): the current source has no
 * single-column natural key for "one platform assignment" the way the old
 * `steige.csv`'s `STEIG_ID` was. `(pattern_id, rbl, wl_line_id, direction, sort_order)`
 * is the upsert's real business key instead — `sort_order` is part of it
 * because the same physical stop can legitimately appear twice in one
 * (line, direction) at two different positions (a ring line revisiting it,
 * or two branches independently passing through it), so it cannot be
 * dropped without rejecting real data.
 * `id` is a DB-generated identity, returned here so callers (the import
 * job's retirement/deletion-guard logic) can track which rows the current
 * batch touched.
 */
export async function upsertMonitorPlatform(
  db: Kysely<DB> | Transaction<DB>,
  input: UpsertMonitorPlatformInput,
): Promise<number> {
  const row = await db
    .insertInto('monitor_platforms')
    .values({
      station_id: input.stationId,
      rbl: input.rbl,
      line_name: input.lineName,
      direction: input.direction,
      sort_order: input.sortOrder,
      platform_label: input.platformLabel,
      wl_line_id: input.wlLineId,
      pattern_id: input.patternId,
      lat: input.lat,
      lon: input.lon,
      deleted: false,
    })
    .onConflict((oc) =>
      oc.columns(['pattern_id', 'rbl', 'wl_line_id', 'direction', 'sort_order']).doUpdateSet({
        station_id: input.stationId,
        line_name: input.lineName,
        platform_label: input.platformLabel,
        lat: input.lat,
        lon: input.lon,
        deleted: false,
      }),
    )
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

export async function listActiveMonitorPlatformIds(
  db: Kysely<DB> | Transaction<DB>,
): Promise<Set<number>> {
  const rows = await db
    .selectFrom('monitor_platforms')
    .select('id')
    .where('deleted', '=', false)
    .execute()
  return new Set(rows.map((r) => r.id))
}

/** Same reasoning as markMonitorStationsDeleted above. */
export async function markMonitorPlatformsDeleted(
  db: Kysely<DB> | Transaction<DB>,
  ids: number[],
): Promise<void> {
  if (ids.length === 0) return
  await db
    .updateTable('monitor_platforms')
    .set({ deleted: true })
    .where(sql<boolean>`id = any(${ids}::int[])`)
    .execute()
}

export interface MonitorStationSearchResult {
  id: number
  name: string
  municipality: string
  lat: number
  lon: number
}

export interface MonitorStationDirectoryEntry extends MonitorStationSearchResult {
  lines: string[]
}

/** Public, location-independent directory for private client-side distance calculation. */
export async function listMonitorStationDirectory(
  db: Kysely<DB>,
): Promise<MonitorStationDirectoryEntry[]> {
  const rows = await db
    .selectFrom('monitor_stations')
    .leftJoin('monitor_platforms', (join) =>
      join
        .onRef('monitor_platforms.station_id', '=', 'monitor_stations.id')
        .on('monitor_platforms.deleted', '=', false),
    )
    .select([
      'monitor_stations.id as id',
      'monitor_stations.name as name',
      'monitor_stations.municipality as municipality',
      'monitor_stations.lat as lat',
      'monitor_stations.lon as lon',
      'monitor_platforms.line_name as line_name',
    ])
    .where('monitor_stations.deleted', '=', false)
    .where('monitor_stations.manually_hidden', '=', false)
    .where(stationInRegion())
    .orderBy('monitor_stations.name')
    .orderBy('monitor_stations.id')
    .orderBy('monitor_platforms.sort_order')
    .orderBy('monitor_platforms.id')
    .execute()

  const stations = new Map<number, MonitorStationDirectoryEntry>()
  const seenLines = new Map<number, Set<string>>()
  for (const row of rows) {
    let station = stations.get(row.id)
    if (!station) {
      station = {
        id: row.id,
        name: row.name,
        municipality: row.municipality,
        lat: row.lat,
        lon: row.lon,
        lines: [],
      }
      stations.set(row.id, station)
      seenLines.set(row.id, new Set())
    }
    if (row.line_name === null) continue
    const normalized = normalizeMonitorLineName(row.line_name)
    const seen = seenLines.get(row.id)!
    if (seen.has(normalized)) continue
    seen.add(normalized)
    station.lines.push(row.line_name)
  }
  return [...stations.values()]
}

/**
 * Tolerant station search (ADR-0049): every query word must appear in the
 * normalized station name, or be the start of the municipality ("baden" finds
 * "Josefsplatz" in "Baden bei Wien"). Case, umlauts and punctuation do not
 * matter (see station-search.ts). A hit purely through the municipality "Wien"
 * does not count — at least one word must then match the name.
 * Ranking: name starts with the query, name contains it, the rest; then by name.
 * The dataset is a few thousand rows, so a plain scan is fine.
 */
export async function searchMonitorStations(
  db: Kysely<DB>,
  query: string,
  limit: number,
): Promise<MonitorStationSearchResult[]> {
  const words = stationSearchWords(query)
  if (words.length === 0) return []
  const phrase = words.join(' ')
  const name = normalizedSqlText(sql.ref('name'))
  const municipality = normalizedSqlText(sql.ref('municipality'))
  const nameMatches = words.map((word) => sql<boolean>`${name} like ${`%${word}%`}`)
  const wordMatches = words.map(
    (word, i) => sql<boolean>`(${nameMatches[i]} or ${municipality} like ${`${word}%`})`,
  )

  return db
    .selectFrom('monitor_stations')
    .select(['id', 'name', 'municipality', 'lat', 'lon'])
    .where('deleted', '=', false)
    .where('manually_hidden', '=', false)
    .where(stationInRegion())
    .where(sql<boolean>`${sql.join(wordMatches, sql` and `)}`)
    .where(
      sql<boolean>`(${sql.join(nameMatches, sql` or `)} or municipality <> ${STATION_SEARCH_GENERIC_MUNICIPALITY})`,
    )
    .orderBy(
      sql`case when ${name} like ${`${phrase}%`} then 0 when ${name} like ${`%${phrase}%`} then 1 else 2 end`,
    )
    .orderBy('name')
    .orderBy('id')
    .limit(limit)
    .execute()
}

export interface MonitorStationWithPlatforms {
  id: number
  name: string
  municipality: string
  platforms: Array<{
    id: number
    rbl: number
    lineName: string
    /** WL `LineID` of this board; null only on rows imported from the legacy feed. */
    wlLineId: number | null
    direction: string
    platformLabel: string | null
  }>
}

/** Resolve a current DIVA or a preserved pre-ADR-0033 HALTESTELLEN_ID. */
async function resolveMonitorStationId(
  db: Kysely<DB>,
  requestedId: number,
): Promise<number | null> {
  const [current, legacy] = await Promise.all([
    db
      // region-guard: Kollisionsprüfung alter IDs muss alle Zeilen sehen; das Ergebnis prüft target unten mit Gebiet
      .selectFrom('monitor_stations')
      .select(['id', 'manually_hidden'])
      .where('id', '=', requestedId)
      .where('deleted', '=', false)
      .executeTakeFirst(),
    db
      .selectFrom('monitor_station_legacy_ids')
      .select('diva')
      .where('legacy_id', '=', requestedId)
      .executeTakeFirst(),
  ])

  // An active hidden row must never become visible through a colliding legacy id.
  if (current?.manually_hidden) return null
  if (current && legacy && current.id !== legacy.diva) return null
  const canonicalId = current?.id ?? legacy?.diva
  if (canonicalId === undefined) return null

  const target = await db
    .selectFrom('monitor_stations')
    .select('id')
    .where('id', '=', canonicalId)
    .where('deleted', '=', false)
    .where('manually_hidden', '=', false)
    .where(stationInRegion())
    .executeTakeFirst()
  return target?.id ?? null
}

interface PhysicalMonitorPlatformRow {
  rbl: number
  line_name: string
  direction: string
}

/**
 * Collapses route-pattern occurrences into physical public boards while
 * preserving every persisted row for line-route construction.
 * Input order is the deterministic sort_order/id preference.
 */
export function collapsePhysicalMonitorPlatforms<T extends PhysicalMonitorPlatformRow>(
  platforms: readonly T[],
): T[] {
  const physicalPlatforms = new Map<string, T>()
  for (const platform of platforms) {
    const key = JSON.stringify([platform.rbl, normalizeMonitorLineName(platform.line_name)])
    const existing = physicalPlatforms.get(key)
    if (!existing || (existing.direction.trim() === '' && platform.direction.trim() !== '')) {
      physicalPlatforms.set(key, platform)
    }
  }
  return [...physicalPlatforms.values()]
}

export async function findMonitorStationWithPlatforms(
  db: Kysely<DB>,
  stationId: number,
): Promise<MonitorStationWithPlatforms | null> {
  const canonicalId = await resolveMonitorStationId(db, stationId)
  if (canonicalId === null) return null
  const station = await db
    .selectFrom('monitor_stations')
    .select(['id', 'name', 'municipality'])
    .where('id', '=', canonicalId)
    .where('deleted', '=', false)
    .where('manually_hidden', '=', false)
    .where(stationInRegion())
    .executeTakeFirst()
  if (!station) return null

  const platforms = await db
    .selectFrom('monitor_platforms')
    .select(['id', 'rbl', 'line_name', 'wl_line_id', 'direction', 'platform_label'])
    .where('station_id', '=', canonicalId)
    .where('deleted', '=', false)
    .orderBy('sort_order')
    .orderBy('id')
    .execute()

  // Route construction keeps every persisted pattern row. Only the public
  // monitor read model collapses them into physical RBL/line boards.

  return {
    ...station,
    platforms: collapsePhysicalMonitorPlatforms(platforms).map((p) => ({
      id: p.id,
      rbl: p.rbl,
      lineName: p.line_name,
      // bigint column: pg returns it as a string.
      wlLineId: p.wl_line_id !== null ? Number(p.wl_line_id) : null,
      direction: p.direction,
      platformLabel: p.platform_label,
    })),
  }
}

export interface MonitorStationByRbl {
  rbl: number
  stationId: number
  name: string
  direction: string
}

/**
 * Reverse lookup of `findMonitorStationWithPlatforms` — RBLs in, resolved
 * stations out. Used by the public disruption location-scope resolution
 * (ADR-0026-Nachtrag/ADR-0027) to turn Wiener-Linien-specific
 * `provider_meta.relatedStops` RBL numbers into the station/direction they
 * actually identify, without ever exposing the raw RBLs themselves. One
 * batched query for an arbitrary RBL list — callers resolve a whole page
 * of disruptions in one call, not one query per disruption.
 */
export async function findMonitorStationsByRbls(
  db: Kysely<DB>,
  rbls: number[],
): Promise<MonitorStationByRbl[]> {
  if (rbls.length === 0) return []

  const rows = await db
    .selectFrom('monitor_platforms')
    // region-guard: über monitor_platforms, die es nur für Wiener-Linien-Halte gibt
    .innerJoin('monitor_stations', 'monitor_stations.id', 'monitor_platforms.station_id')
    .select([
      'monitor_platforms.rbl as rbl',
      'monitor_stations.id as station_id',
      'monitor_stations.name as name',
      'monitor_platforms.direction as direction',
    ])
    .where('monitor_platforms.rbl', 'in', rbls)
    .where('monitor_platforms.deleted', '=', false)
    .where('monitor_stations.deleted', '=', false)
    .where('monitor_stations.manually_hidden', '=', false)
    .execute()

  return rows.map((r) => ({
    rbl: r.rbl,
    stationId: r.station_id,
    name: r.name,
    direction: r.direction,
  }))
}

/**
 * WL line names are canonical uppercase as stored (from linien.csv), but
 * there is no existing case-insensitive lookup for them anywhere in the
 * backend — every existing consumer of `lines.name`/`monitor_platforms.line_name`
 * (e.g. lines-repository.ts's `nameIn` filter) matches exact case. This is
 * the one new normalization rule GET /v1/monitor/lines/{line}/route needs,
 * kept local to this module rather than promoted to a shared helper until a
 * second caller actually needs it.
 */
export function normalizeMonitorLineName(name: string): string {
  return name.trim().toUpperCase()
}

export interface MonitorLineRouteStop {
  stationId: number
  name: string
  municipality: string
  order: number
  rbls: number[]
  platformLabels: string[]
  transfers: string[]
  lat: number
  lon: number
}

export interface MonitorLineRouteVariant extends Omit<LineRouteVariant, 'stops'> {
  stops: MonitorLineRouteStop[]
}

export interface MonitorLineRouteDirection extends Omit<LineRouteDirection, 'variants'> {
  variants: MonitorLineRouteVariant[]
}

export interface MonitorLineRoute {
  /** Canonical line name as stored (not the possibly differently-cased caller input). */
  lineName: string
  directions: MonitorLineRouteDirection[]
  /** ADR-0038: directionless source patterns of a line that also has directed ones. */
  unassignedVariants: MonitorLineRouteVariant[]
}

/**
 * Loads the ordered stop sequence for one Wiener Linien line — see
 * docs/adr/0025-monitor-line-route.md for the audit behind the grouping
 * rules applied in buildLineRoute(). Returns `null` for an unknown line
 * (the route layer turns that into a 404), never a guessed/empty route.
 */
export async function getMonitorLineRoute(
  db: Kysely<DB>,
  lineName: string,
): Promise<MonitorLineRoute | null> {
  const normalized = normalizeMonitorLineName(lineName)

  const rows = await routeRowsQuery(db)
    .where(sql<boolean>`upper(monitor_platforms.line_name) = ${normalized}`)
    .execute()

  if (rows.length === 0) {
    return null
  }

  const canonicalLineName = rows[0]!.line_name
  const platformRows = rows.map(toRoutePlatformRow)

  const stationIds = [...new Set(platformRows.map((r) => r.stationId))]
  const transfersByStation = await loadTransfersByStation(db, stationIds, canonicalLineName)

  const withTransfers = (variant: LineRouteVariant): MonitorLineRouteVariant => ({
    ...variant,
    stops: variant.stops.map((stop) => ({
      ...stop,
      transfers: transfersByStation.get(stop.stationId) ?? [],
    })),
  })
  const route = buildLineRoute(platformRows)

  return {
    lineName: canonicalLineName,
    directions: route.directions.map((direction) => ({
      ...direction,
      variants: direction.variants.map(withTransfers),
    })),
    unassignedVariants: route.unassignedVariants.map(withTransfers),
  }
}

/** The visible route rows — one definition for the endpoint and the drift check. */
function routeRowsQuery(db: Kysely<DB>) {
  return (
    db
      .selectFrom('monitor_platforms')
      // region-guard: über monitor_platforms, die es nur für Wiener-Linien-Halte gibt
      .innerJoin('monitor_stations', 'monitor_stations.id', 'monitor_platforms.station_id')
      .select([
        'monitor_platforms.id as platform_id',
        'monitor_platforms.station_id as station_id',
        'monitor_stations.name as station_name',
        'monitor_stations.municipality as municipality',
        'monitor_stations.lat as lat',
        'monitor_stations.lon as lon',
        'monitor_platforms.rbl as rbl',
        'monitor_platforms.direction as direction',
        'monitor_platforms.sort_order as sort_order',
        'monitor_platforms.wl_line_id as wl_line_id',
        'monitor_platforms.pattern_id as pattern_id',
        'monitor_platforms.platform_label as platform_label',
        'monitor_platforms.line_name as line_name',
      ])
      .where('monitor_platforms.deleted', '=', false)
      .where('monitor_stations.deleted', '=', false)
      .where('monitor_stations.manually_hidden', '=', false)
  )
}

type RouteRow = Awaited<ReturnType<ReturnType<typeof routeRowsQuery>['execute']>>[number]

function toRoutePlatformRow(r: RouteRow): LineRoutePlatformRow {
  return {
    platformId: r.platform_id,
    stationId: r.station_id,
    stationName: r.station_name,
    municipality: r.municipality,
    lat: r.lat,
    lon: r.lon,
    rbl: r.rbl,
    direction: r.direction,
    sortOrder: r.sort_order,
    // wl_line_id is a bigint column — pg returns it as a string, not a
    // number (see platform/database/types.ts's BigintAsString). Real values
    // are far below Number.MAX_SAFE_INTEGER, so parsing here is safe.
    wlLineId: r.wl_line_id !== null ? Number(r.wl_line_id) : null,
    patternId: r.pattern_id,
    platformLabel: r.platform_label,
  }
}

/**
 * ADR-0038 drift check: every visible route row of every line, grouped by
 * canonical line name — one query, no IN list.
 */
export async function loadAllMonitorRouteRows(
  db: Kysely<DB>,
): Promise<Map<string, LineRoutePlatformRow[]>> {
  const rows = await routeRowsQuery(db).execute()
  const byLine = new Map<string, LineRoutePlatformRow[]>()
  for (const row of rows) {
    const list = byLine.get(row.line_name) ?? []
    list.push(toRoutePlatformRow(row))
    byLine.set(row.line_name, list)
  }
  return byLine
}

/**
 * One query for every station this route touches, rather than one query
 * per stop — same "resolve once, apply per station" shape already used by
 * `stationDisruptionsRoute` in api/v1/monitor.route.ts.
 */
async function loadTransfersByStation(
  db: Kysely<DB>,
  stationIds: number[],
  excludeLineName: string,
): Promise<Map<number, string[]>> {
  if (stationIds.length === 0) {
    return new Map()
  }
  const excludeNormalized = normalizeMonitorLineName(excludeLineName)

  const rows = await db
    .selectFrom('monitor_platforms')
    .select(['station_id', 'line_name'])
    .distinct()
    .where('deleted', '=', false)
    .where('station_id', 'in', stationIds)
    .where(sql<boolean>`upper(line_name) <> ${excludeNormalized}`)
    .execute()

  const byStation = new Map<number, Set<string>>()
  for (const row of rows) {
    const set = byStation.get(row.station_id) ?? new Set<string>()
    set.add(row.line_name)
    byStation.set(row.station_id, set)
  }

  return new Map(
    [...byStation.entries()].map(([stationId, names]) => [
      stationId,
      [...names].sort((a, b) => a.localeCompare(b)),
    ]),
  )
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely, Transaction } from 'kysely'

import type { DB } from '../../platform/database/types.js'
import type { GtfsFeed } from '../../providers/gtfs/gtfs-feed.js'
import type { LinkPlatform, LinkStation, StopLink } from './domain/stop-links.js'
import type { TimetableFeedProfile } from './domain/feed-profiles.js'
import { stationInRegion, WIEN_REGION } from '../monitor/monitor-repository.js'

/**
 * Write side of the timetable (ADR-0055): one feed version per import,
 * written with `unnest` batches, activated and the previous version removed
 * in the caller's transaction.
 */

type Db = Kysely<DB> | Transaction<DB>

export interface TimetableFeedState {
  activeVersionId: number | null
  etag: string | null
  lastModified: string | null
  sourceUrl: string | null
  validFrom: string | null
  validTo: string | null
  tripCount: number | null
}

export async function loadFeedState(db: Db, feedKey: string): Promise<TimetableFeedState> {
  const row = await db
    .selectFrom('timetable_feeds as f')
    .leftJoin('timetable_feed_versions as v', 'v.id', 'f.active_version_id')
    .select([
      'f.active_version_id',
      'v.etag',
      'v.last_modified',
      'v.source_url',
      'v.trip_count',
      sql<string | null>`v.valid_from::text`.as('valid_from'),
      sql<string | null>`v.valid_to::text`.as('valid_to'),
    ])
    .where('f.feed_key', '=', feedKey)
    .executeTakeFirst()
  return {
    activeVersionId: row?.active_version_id ?? null,
    etag: row?.etag ?? null,
    lastModified: row?.last_modified ?? null,
    sourceUrl: row?.source_url ?? null,
    validFrom: row?.valid_from ?? null,
    validTo: row?.valid_to ?? null,
    tripCount: row?.trip_count ?? null,
  }
}

export async function markFeedChecked(db: Db, feedKey: string, providerId: string): Promise<void> {
  await db
    .insertInto('timetable_feeds')
    .values({ feed_key: feedKey, provider_id: providerId, last_checked_at: new Date() })
    .onConflict((oc) => oc.column('feed_key').doUpdateSet({ last_checked_at: new Date() }))
    .execute()
}

/**
 * Stations and platforms a feed's stops may link to. `region` keeps the
 * linking inside one area (ADR-0057); the import passes nothing today, so
 * only Vienna's stations are candidates until a feed names its region.
 */
export async function loadLinkTargets(
  db: Db,
  region: string = WIEN_REGION,
): Promise<{ stations: LinkStation[]; platforms: LinkPlatform[] }> {
  const stations = await db
    .selectFrom('monitor_stations')
    .select(['id', 'diva', 'dhid', 'lat', 'lon'])
    .where('deleted', '=', false)
    .where(stationInRegion(region))
    .execute()
  const platforms = await db
    .selectFrom('monitor_platforms')
    .select(['id', 'station_id', 'line_name', 'lat', 'lon'])
    .where('deleted', '=', false)
    .execute()
  return {
    stations,
    platforms: platforms.map((p) => ({
      id: p.id,
      stationId: p.station_id,
      lineName: p.line_name,
      lat: p.lat,
      lon: p.lon,
    })),
  }
}

/** Pairs of column name and PostgreSQL array element type. */
type Columns = ReadonlyArray<readonly [string, string]>

const BATCH_SIZE = 5_000

async function insertRows(
  db: Db,
  table: string,
  columns: Columns,
  rows: ReadonlyArray<readonly unknown[]>,
): Promise<void> {
  for (let start = 0; start < rows.length; start += BATCH_SIZE) {
    const batch = rows.slice(start, start + BATCH_SIZE)
    const arrays = columns.map((_, index) => batch.map((row) => row[index] ?? null))
    await sql`
      INSERT INTO ${sql.table(table)} (${sql.join(columns.map(([name]) => sql.ref(name)))})
      SELECT * FROM unnest(${sql.join(
        arrays.map((values, index) => sql`${values}::${sql.raw(columns[index]![1])}[]`),
      )})
    `.execute(db)
  }
}

export interface NewFeedVersion {
  feedKey: string
  sourceUrl: string
  etag: string | null
  lastModified: string | null
  validFrom: string | null
  validTo: string | null
}

/** Writes a complete feed version and returns its id. Not yet active. */
export async function insertFeedVersion(
  db: Db,
  version: NewFeedVersion,
  feed: GtfsFeed,
): Promise<number> {
  const patternStopCount = feed.patterns.reduce((n, p) => n + p.stops.length, 0)
  const { id: versionId } = await db
    .insertInto('timetable_feed_versions')
    .values({
      feed_key: version.feedKey,
      source_url: version.sourceUrl,
      etag: version.etag,
      last_modified: version.lastModified,
      valid_from: version.validFrom,
      valid_to: version.validTo,
      trip_count: feed.trips.length,
      pattern_count: feed.patterns.length,
      stop_count: feed.stops.length,
    })
    .returning('id')
    .executeTakeFirstOrThrow()

  const stopNames = new Map(feed.stops.map((s) => [s.stopId, s.name]))
  await insertRows(
    db,
    'timetable_routes',
    [
      ['version_id', 'int'],
      ['route_id', 'text'],
      ['agency_id', 'text'],
      ['short_name', 'text'],
      ['long_name', 'text'],
      ['route_type', 'smallint'],
    ],
    feed.routes.map((r) => [
      versionId,
      r.routeId,
      r.agencyId,
      r.shortName,
      r.longName,
      r.routeType,
    ]),
  )
  await insertRows(
    db,
    'timetable_stops',
    [
      ['version_id', 'int'],
      ['stop_id', 'text'],
      ['name', 'text'],
      ['station_name', 'text'],
      ['lat', 'float8'],
      ['lon', 'float8'],
      ['location_type', 'smallint'],
      ['parent_station', 'text'],
      ['platform_code', 'text'],
    ],
    feed.stops.map((s) => [
      versionId,
      s.stopId,
      s.name,
      (s.parentStation ? stopNames.get(s.parentStation) : undefined) || s.name,
      s.lat,
      s.lon,
      s.locationType,
      s.parentStation,
      s.platformCode,
    ]),
  )
  const patternRows: unknown[][] = []
  for (const pattern of feed.patterns) {
    pattern.stops.forEach((stop, index) => {
      patternRows.push([
        versionId,
        pattern.id,
        index,
        stop.stopId,
        stop.arrivalOffset,
        stop.departureOffset,
        stop.pickupType,
        stop.dropOffType,
        index === pattern.stops.length - 1,
      ])
    })
  }
  if (patternRows.length !== patternStopCount) {
    throw new Error('pattern stop count mismatch')
  }
  await insertRows(
    db,
    'timetable_pattern_stops',
    [
      ['version_id', 'int'],
      ['pattern_id', 'int'],
      ['seq', 'smallint'],
      ['stop_id', 'text'],
      ['arrival_offset', 'int'],
      ['departure_offset', 'int'],
      ['pickup_type', 'smallint'],
      ['drop_off_type', 'smallint'],
      ['is_last', 'boolean'],
    ],
    patternRows,
  )
  await insertRows(
    db,
    'timetable_trips',
    [
      ['version_id', 'int'],
      ['trip_id', 'text'],
      ['route_id', 'text'],
      ['service_id', 'text'],
      ['pattern_id', 'int'],
      ['start_seconds', 'int'],
      ['headsign', 'text'],
      ['short_name', 'text'],
      ['direction_id', 'smallint'],
    ],
    feed.trips.map((t) => [
      versionId,
      t.tripId,
      t.routeId,
      t.serviceId,
      t.patternId,
      t.startSeconds,
      t.headsign,
      t.shortName,
      t.directionId,
    ]),
  )
  await insertRows(
    db,
    'timetable_services',
    [
      ['version_id', 'int'],
      ['service_id', 'text'],
      ['weekdays', 'smallint'],
      ['start_date', 'date'],
      ['end_date', 'date'],
    ],
    feed.services.map((s) => [versionId, s.serviceId, s.weekdays, s.startDate, s.endDate]),
  )
  await insertRows(
    db,
    'timetable_service_dates',
    [
      ['version_id', 'int'],
      ['service_id', 'text'],
      ['date', 'date'],
      ['exception_type', 'smallint'],
    ],
    feed.serviceExceptions.map((e) => [versionId, e.serviceId, e.date, e.exceptionType]),
  )
  return versionId
}

export async function replaceStopLinks(
  db: Db,
  versionId: number,
  links: readonly StopLink[],
): Promise<void> {
  await db.deleteFrom('timetable_stop_links').where('version_id', '=', versionId).execute()
  await insertRows(
    db,
    'timetable_stop_links',
    [
      ['version_id', 'int'],
      ['stop_id', 'text'],
      ['station_id', 'int'],
      ['platform_id', 'int'],
      ['method', 'text'],
      ['distance_m', 'real'],
    ],
    links.map((l) => [versionId, l.stopId, l.stationId, l.platformId, l.method, l.distanceM]),
  )
  await db
    .updateTable('timetable_feed_versions')
    .set({ linked_stop_count: links.length })
    .where('id', '=', versionId)
    .execute()
}

/** Makes `versionId` the active version of its feed and deletes every other version of it. */
export async function activateFeedVersion(
  db: Db,
  profile: TimetableFeedProfile,
  versionId: number,
): Promise<void> {
  await db
    .insertInto('timetable_feeds')
    .values({
      feed_key: profile.key,
      provider_id: profile.providerId,
      active_version_id: versionId,
      last_checked_at: new Date(),
    })
    .onConflict((oc) =>
      oc
        .column('feed_key')
        .doUpdateSet({ active_version_id: versionId, last_checked_at: new Date() }),
    )
    .execute()
  await db
    .deleteFrom('timetable_feed_versions')
    .where('feed_key', '=', profile.key)
    .where('id', '<>', versionId)
    .execute()
}

/** Line names per stop of a stored version, upper-case, for the platform matching. */
export async function loadStopLinkInputs(
  db: Db,
  versionId: number,
  profile: TimetableFeedProfile,
): Promise<Array<{ stopId: string; lat: number; lon: number; lines: Set<string> }>> {
  const stops = await db
    .selectFrom('timetable_stops')
    .select(['stop_id', 'lat', 'lon'])
    .where('version_id', '=', versionId)
    .where('location_type', '=', 0)
    .execute()
  // Distinct (pattern, route, category) first: joining every trip to every
  // pattern stop would touch 8.9 million rows for Wiener Linien.
  const served = await sql<{
    stop_id: string
    agency_id: string
    short_name: string
    route_type: number
    trip_short_name: string | null
  }>`
    WITH pr AS (
      SELECT DISTINCT pattern_id, route_id, split_part(coalesce(short_name, ''), ' ', 1) AS category
      FROM timetable_trips
      WHERE version_id = ${versionId}
    )
    SELECT DISTINCT ps.stop_id, r.agency_id, r.short_name, r.route_type,
           nullif(pr.category, '') AS trip_short_name
    FROM pr
    JOIN timetable_pattern_stops ps ON ps.version_id = ${versionId} AND ps.pattern_id = pr.pattern_id
    JOIN timetable_routes r ON r.version_id = ${versionId} AND r.route_id = pr.route_id
  `.execute(db)
  const lines = new Map<string, Set<string>>()
  for (const row of served.rows) {
    const name = profile
      .lineName(
        { agencyId: row.agency_id, shortName: row.short_name, routeType: row.route_type },
        { shortName: row.trip_short_name },
      )
      .toUpperCase()
    const set = lines.get(row.stop_id) ?? new Set<string>()
    set.add(name)
    lines.set(row.stop_id, set)
  }
  return stops.map((s) => ({
    stopId: s.stop_id,
    lat: s.lat,
    lon: s.lon,
    lines: lines.get(s.stop_id) ?? new Set<string>(),
  }))
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely } from 'kysely'

import type { DB } from '../../platform/database/types.js'
import {
  addDays,
  formatLocalIso,
  localDate,
  serviceDayStartMs,
} from '../../providers/gtfs/gtfs-time.js'
import { activeServicesOn } from '../../providers/gtfs/service-calendar.js'
import type { ServiceException, ServicePattern } from '../../providers/gtfs/service-calendar.js'
import { profileFor } from './domain/feed-profiles.js'
import type { TimetableFeedKey, TimetableOperator } from './domain/feed-profiles.js'

/**
 * Read side of the timetable (ADR-0055): scheduled departures at one
 * Abfahrtsmonitor station. For every active feed version with stops linked
 * to the station, the services running on each relevant service day are
 * resolved in TypeScript (calendar + exceptions, a few hundred rows), and
 * PostgreSQL finds the trips whose timed pattern passes one of the
 * station's stops inside the time window.
 *
 * GTFS times beyond 24:00 belong to the previous service day, so the day
 * before the requested one is always included.
 */

export interface TimetableDeparture {
  timePlanned: string
  /** Epoch ms, for sorting and tests. */
  instantMs: number
  line: string
  mode: string | null
  operator: TimetableOperator
  towards: string
  platform: string | null
  platformId: number | null
  trainNumber: string | null
  via: string[]
}

export interface TimetableCoverage {
  operator: TimetableOperator
  validFrom: string | null
  validTo: string | null
  coversRequestedDay: boolean
}

export interface StationTimetable {
  departures: TimetableDeparture[]
  coverage: TimetableCoverage[]
}

export interface StationTimetableQuery {
  stationId: number
  fromMs: number
  /** How far ahead to look. */
  horizonMinutes: number
  limit: number
  operator?: TimetableOperator
}

const MAX_VIA = 4

interface ActiveVersion {
  feedKey: TimetableFeedKey
  versionId: number
  validFrom: string | null
  validTo: string | null
}

async function loadActiveVersions(db: Kysely<DB>): Promise<ActiveVersion[]> {
  const rows = await db
    .selectFrom('timetable_feeds as f')
    .innerJoin('timetable_feed_versions as v', 'v.id', 'f.active_version_id')
    .select([
      'f.feed_key',
      'v.id',
      sql<string | null>`v.valid_from::text`.as('valid_from'),
      sql<string | null>`v.valid_to::text`.as('valid_to'),
    ])
    .execute()
  return rows
    .filter((r) => r.feed_key === 'wiener-linien' || r.feed_key === 'oebb')
    .map((r) => ({
      feedKey: r.feed_key as TimetableFeedKey,
      versionId: r.id,
      validFrom: r.valid_from,
      validTo: r.valid_to,
    }))
}

async function servicesOn(
  db: Kysely<DB>,
  versionId: number,
  dates: readonly string[],
): Promise<Map<string, Set<string>>> {
  const patterns: ServicePattern[] = (
    await db
      .selectFrom('timetable_services')
      .select([
        'service_id',
        'weekdays',
        sql<string>`start_date::text`.as('start_date'),
        sql<string>`end_date::text`.as('end_date'),
      ])
      .where('version_id', '=', versionId)
      .execute()
  ).map((r) => ({
    serviceId: r.service_id,
    weekdays: r.weekdays,
    startDate: r.start_date,
    endDate: r.end_date,
  }))
  const exceptions: ServiceException[] = (
    await db
      .selectFrom('timetable_service_dates')
      .select(['service_id', sql<string>`date::text`.as('date'), 'exception_type'])
      .where('version_id', '=', versionId)
      .where(sql<boolean>`date = ANY(${[...dates]}::date[])`)
      .execute()
  ).map((r) => ({
    serviceId: r.service_id,
    date: r.date,
    exceptionType: r.exception_type === 1 ? 1 : 2,
  }))
  return new Map(dates.map((date) => [date, activeServicesOn(date, patterns, exceptions)]))
}

interface DepartureRow {
  trip_id: string
  pattern_id: number
  seq: number
  stop_id: string
  departure_seconds: number
  headsign: string | null
  short_name: string | null
  agency_id: string
  route_short_name: string
  route_type: number
  platform_code: string | null
  platform_id: number | null
  platform_label: string | null
}

export async function getStationTimetable(
  db: Kysely<DB>,
  query: StationTimetableQuery,
): Promise<StationTimetable> {
  const requestedDay = localDate(query.fromMs)
  const toMs = query.fromMs + query.horizonMinutes * 60_000
  const lastDay = localDate(toMs)
  const versions = await loadActiveVersions(db)

  const coverage: TimetableCoverage[] = []
  const departures: TimetableDeparture[] = []

  for (const version of versions) {
    const profile = profileFor(version.feedKey)
    if (query.operator !== undefined && query.operator !== profile.operator) continue
    coverage.push({
      operator: profile.operator,
      validFrom: version.validFrom,
      validTo: version.validTo,
      coversRequestedDay:
        version.validFrom !== null &&
        version.validTo !== null &&
        version.validFrom <= requestedDay &&
        requestedDay <= version.validTo,
    })

    const stopIds = (
      await db
        .selectFrom('timetable_stop_links')
        .select('stop_id')
        .where('version_id', '=', version.versionId)
        .where('station_id', '=', query.stationId)
        .execute()
    ).map((r) => r.stop_id)
    if (stopIds.length === 0) continue

    const days: string[] = []
    for (let day = addDays(requestedDay, -1); day <= lastDay; day = addDays(day, 1)) days.push(day)
    const services = await servicesOn(db, version.versionId, days)

    const rows: Array<DepartureRow & { dayStartMs: number }> = []
    for (const day of days) {
      const active = [...(services.get(day) ?? [])]
      if (active.length === 0) continue
      const dayStartMs = serviceDayStartMs(day)
      const lo = Math.floor((query.fromMs - dayStartMs) / 1000)
      const hi = Math.floor((toMs - dayStartMs) / 1000)
      if (hi < 0) continue
      const result = await sql<DepartureRow>`
        SELECT t.trip_id, ps.pattern_id, ps.seq, ps.stop_id,
               t.start_seconds + ps.departure_offset AS departure_seconds,
               t.headsign, t.short_name, r.agency_id, r.short_name AS route_short_name, r.route_type,
               s.platform_code, l.platform_id, mp.platform_label
        FROM timetable_pattern_stops ps
        JOIN timetable_trips t
          ON t.version_id = ps.version_id AND t.pattern_id = ps.pattern_id
         AND t.start_seconds BETWEEN ${lo} - ps.departure_offset AND ${hi} - ps.departure_offset
        JOIN timetable_routes r ON r.version_id = t.version_id AND r.route_id = t.route_id
        JOIN timetable_stops s ON s.version_id = ps.version_id AND s.stop_id = ps.stop_id
        JOIN timetable_stop_links l ON l.version_id = ps.version_id AND l.stop_id = ps.stop_id
        LEFT JOIN monitor_platforms mp ON mp.id = l.platform_id
        WHERE ps.version_id = ${version.versionId}
          AND ps.stop_id = ANY(${stopIds}::text[])
          AND NOT ps.is_last
          AND ps.pickup_type <> 1
          AND t.service_id = ANY(${active}::text[])
        ORDER BY departure_seconds
        LIMIT ${query.limit}
      `.execute(db)
      for (const row of result.rows) rows.push({ ...row, dayStartMs })
    }
    if (rows.length === 0) continue

    // Remaining stops of each pattern: destination fallback and „via“.
    const patternIds = [...new Set(rows.map((r) => r.pattern_id))]
    const patternStops = await sql<{
      pattern_id: number
      seq: number
      station_name: string
      drop_off_type: number
    }>`
      SELECT ps.pattern_id, ps.seq, s.station_name, ps.drop_off_type
      FROM timetable_pattern_stops ps
      JOIN timetable_stops s ON s.version_id = ps.version_id AND s.stop_id = ps.stop_id
      WHERE ps.version_id = ${version.versionId} AND ps.pattern_id = ANY(${patternIds}::int[])
      ORDER BY ps.pattern_id, ps.seq
    `.execute(db)
    const byPattern = new Map<number, Array<{ seq: number; name: string; dropOff: number }>>()
    for (const row of patternStops.rows) {
      const list = byPattern.get(row.pattern_id) ?? []
      list.push({ seq: row.seq, name: row.station_name, dropOff: row.drop_off_type })
      byPattern.set(row.pattern_id, list)
    }

    for (const row of rows) {
      const stops = byPattern.get(row.pattern_id) ?? []
      const last = stops[stops.length - 1]
      const here = stops.find((s) => s.seq === row.seq)?.name
      const route = {
        agencyId: row.agency_id,
        shortName: row.route_short_name,
        routeType: row.route_type,
      }
      const trip = { shortName: row.short_name }
      const via: string[] = []
      if (profile.showVia) {
        const seen = new Set<string>([here ?? '', last?.name ?? ''])
        for (const stop of stops) {
          if (stop.seq <= row.seq || stop === last || stop.dropOff === 1) continue
          if (seen.has(stop.name)) continue
          seen.add(stop.name)
          via.push(stop.name)
          if (via.length === MAX_VIA) break
        }
      }
      const instantMs = row.dayStartMs + row.departure_seconds * 1000
      departures.push({
        timePlanned: formatLocalIso(instantMs),
        instantMs,
        line: profile.lineName(route, trip),
        mode: profile.mode(route, trip),
        operator: profile.operator,
        towards: profile.towards(row.headsign ?? last?.name ?? ''),
        platform: profile.linkPlatforms ? row.platform_label : row.platform_code,
        platformId: row.platform_id,
        trainNumber: profile.trainNumber(trip),
        via,
      })
    }
  }

  departures.sort((a, b) => a.instantMs - b.instantMs || a.line.localeCompare(b.line, 'de'))
  return {
    departures: departures
      .filter((d) => d.instantMs >= query.fromMs && d.instantMs <= toMs)
      .slice(0, query.limit),
    coverage,
  }
}

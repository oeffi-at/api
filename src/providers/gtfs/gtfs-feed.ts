// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { parseGtfsDate, parseGtfsTime } from './gtfs-time.js'
import type { GtfsArchive, GtfsRow } from './gtfs-zip.js'
import type { ServiceException, ServicePattern } from './service-calendar.js'

/**
 * Reads a GTFS archive into the compact model the timetable module stores
 * (ADR-0055): instead of one row per stop and trip (`stop_times.txt`, 8.9
 * million rows for Wiener Linien), trips that serve the same stops with the
 * same time gaps share one *timed pattern*. Measured on the Wiener Linien
 * feed of 2026-12-07: 468,334 trips use only 12,754 timed patterns.
 *
 * `stop_times.txt` must list each trip's rows together (both feeds do);
 * rows of one trip spread over the file would otherwise need the whole
 * file in memory. A trip that shows up again after its block ended counts
 * as invalid, and a feed with many invalid rows is rejected by the import.
 */

export interface GtfsAgency {
  agencyId: string
  name: string
}

export interface GtfsRoute {
  routeId: string
  agencyId: string
  shortName: string
  longName: string
  routeType: number
}

export interface GtfsStop {
  stopId: string
  name: string
  lat: number
  lon: number
  /** 0/empty = stop or platform, 1 = station, 2+ = entrance, node, boarding area. */
  locationType: number
  parentStation: string | null
  platformCode: string | null
}

export interface GtfsPatternStop {
  stopId: string
  arrivalOffset: number
  departureOffset: number
  /** 1 = no boarding here. */
  pickupType: number
  /** 1 = no alighting here. */
  dropOffType: number
}

export interface GtfsPattern {
  id: number
  stops: GtfsPatternStop[]
}

export interface GtfsTrip {
  tripId: string
  routeId: string
  serviceId: string
  patternId: number
  /** Departure at the first stop, seconds after the service day reference point (may exceed 24 h). */
  startSeconds: number
  headsign: string | null
  /** `trip_short_name`, the train number in the ÖBB feed (`RJ 658`). */
  shortName: string | null
  directionId: number | null
}

export interface GtfsFeed {
  agencies: GtfsAgency[]
  routes: GtfsRoute[]
  stops: GtfsStop[]
  services: ServicePattern[]
  serviceExceptions: ServiceException[]
  patterns: GtfsPattern[]
  trips: GtfsTrip[]
  stats: {
    stopTimesRead: number
    tripsRead: number
    tripsKept: number
    /** Rows or trips dropped as malformed (unparsable time, unknown trip, …). */
    invalid: number
  }
}

export interface GtfsReadOptions {
  /**
   * Decides per trip whether it is kept (ÖBB: only trips that stop in
   * Vienna or at a Badner Bahn station). Gets the stop ids in order.
   */
  keepTrip?: (stopIds: readonly string[]) => boolean
}

interface TripMeta {
  routeId: string
  serviceId: string
  headsign: string | null
  shortName: string | null
  directionId: number | null
}

const WEEKDAY_COLUMNS = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const

function text(row: GtfsRow, column: string): string {
  return (row[column] ?? '').trim()
}

function optionalText(row: GtfsRow, column: string): string | null {
  const value = text(row, column)
  return value === '' ? null : value
}

function intOr(row: GtfsRow, column: string, fallback: number): number {
  const value = text(row, column)
  if (value === '') return fallback
  const parsed = Number(value)
  return Number.isInteger(parsed) ? parsed : fallback
}

interface PendingStopTime {
  sequence: number
  stopId: string
  arrival: number
  departure: number
  pickupType: number
  dropOffType: number
}

export async function readGtfsFeed(
  archive: GtfsArchive,
  options: GtfsReadOptions = {},
): Promise<GtfsFeed> {
  let invalid = 0

  const agencies: GtfsAgency[] = []
  for await (const row of archive.rows('agency.txt')) {
    agencies.push({ agencyId: text(row, 'agency_id'), name: text(row, 'agency_name') })
  }

  const allRoutes = new Map<string, GtfsRoute>()
  for await (const row of archive.rows('routes.txt')) {
    const routeId = text(row, 'route_id')
    if (routeId === '') {
      invalid += 1
      continue
    }
    allRoutes.set(routeId, {
      routeId,
      agencyId: text(row, 'agency_id') || (agencies[0]?.agencyId ?? ''),
      shortName: text(row, 'route_short_name'),
      longName: text(row, 'route_long_name'),
      routeType: intOr(row, 'route_type', 3),
    })
  }

  const allStops = new Map<string, GtfsStop>()
  for await (const row of archive.rows('stops.txt')) {
    const stopId = text(row, 'stop_id')
    const lat = Number(text(row, 'stop_lat'))
    const lon = Number(text(row, 'stop_lon'))
    if (stopId === '' || !Number.isFinite(lat) || !Number.isFinite(lon)) {
      invalid += 1
      continue
    }
    allStops.set(stopId, {
      stopId,
      name: text(row, 'stop_name'),
      lat,
      lon,
      locationType: intOr(row, 'location_type', 0),
      parentStation: optionalText(row, 'parent_station'),
      platformCode: optionalText(row, 'platform_code'),
    })
  }

  const allServices: ServicePattern[] = []
  if (archive.has('calendar.txt')) {
    for await (const row of archive.rows('calendar.txt')) {
      const startDate = parseGtfsDate(text(row, 'start_date'))
      const endDate = parseGtfsDate(text(row, 'end_date'))
      if (startDate === null || endDate === null) {
        invalid += 1
        continue
      }
      let weekdays = 0
      WEEKDAY_COLUMNS.forEach((column, index) => {
        if (text(row, column) === '1') weekdays |= 1 << index
      })
      allServices.push({ serviceId: text(row, 'service_id'), weekdays, startDate, endDate })
    }
  }

  const allExceptions: ServiceException[] = []
  if (archive.has('calendar_dates.txt')) {
    for await (const row of archive.rows('calendar_dates.txt')) {
      const date = parseGtfsDate(text(row, 'date'))
      const type = text(row, 'exception_type')
      if (date === null || (type !== '1' && type !== '2')) {
        invalid += 1
        continue
      }
      allExceptions.push({
        serviceId: text(row, 'service_id'),
        date,
        exceptionType: type === '1' ? 1 : 2,
      })
    }
  }

  const tripMeta = new Map<string, TripMeta>()
  let tripsRead = 0
  for await (const row of archive.rows('trips.txt')) {
    const tripId = text(row, 'trip_id')
    const routeId = text(row, 'route_id')
    if (tripId === '' || !allRoutes.has(routeId)) {
      invalid += 1
      continue
    }
    tripsRead += 1
    const direction = text(row, 'direction_id')
    tripMeta.set(tripId, {
      routeId,
      serviceId: text(row, 'service_id'),
      headsign: optionalText(row, 'trip_headsign'),
      shortName: optionalText(row, 'trip_short_name'),
      directionId: direction === '0' || direction === '1' ? Number(direction) : null,
    })
  }

  const patternIds = new Map<string, number>()
  const patterns: GtfsPattern[] = []
  const trips: GtfsTrip[] = []
  let stopTimesRead = 0
  let currentTrip: string | null = null
  let pending: PendingStopTime[] = []

  const flush = () => {
    if (currentTrip === null) return
    const tripId = currentTrip
    const rows = pending
    currentTrip = null
    pending = []
    const meta = tripMeta.get(tripId)
    tripMeta.delete(tripId)
    if (!meta || rows.length < 2) {
      invalid += 1
      return
    }
    rows.sort((a, b) => a.sequence - b.sequence)
    if (options.keepTrip && !options.keepTrip(rows.map((r) => r.stopId))) {
      return
    }
    const start = rows[0]!.departure
    const stops: GtfsPatternStop[] = rows.map((r) => ({
      stopId: r.stopId,
      arrivalOffset: r.arrival - start,
      departureOffset: r.departure - start,
      pickupType: r.pickupType,
      dropOffType: r.dropOffType,
    }))
    const key = stops
      .map(
        (s) =>
          `${s.stopId}|${s.arrivalOffset}|${s.departureOffset}|${s.pickupType}|${s.dropOffType}`,
      )
      .join(';')
    let patternId = patternIds.get(key)
    if (patternId === undefined) {
      patternId = patterns.length + 1
      patternIds.set(key, patternId)
      patterns.push({ id: patternId, stops })
    }
    trips.push({
      tripId,
      routeId: meta.routeId,
      serviceId: meta.serviceId,
      headsign: meta.headsign,
      shortName: meta.shortName,
      directionId: meta.directionId,
      patternId,
      startSeconds: start,
    })
  }

  let badTrip: string | null = null
  for await (const row of archive.rows('stop_times.txt')) {
    stopTimesRead += 1
    const tripId = text(row, 'trip_id')
    if (tripId !== currentTrip) {
      flush()
      currentTrip = tripId
      badTrip = null
    }
    if (badTrip === tripId) continue
    const arrivalRaw = parseGtfsTime(text(row, 'arrival_time'))
    const departureRaw = parseGtfsTime(text(row, 'departure_time'))
    const arrival = arrivalRaw ?? departureRaw
    const departure = departureRaw ?? arrivalRaw
    const sequence = Number(text(row, 'stop_sequence'))
    if (arrival === null || departure === null || !Number.isFinite(sequence)) {
      // A trip with a gap cannot be placed in time; drop it as a whole.
      badTrip = tripId
      pending = []
      continue
    }
    pending.push({
      sequence,
      stopId: text(row, 'stop_id'),
      arrival,
      departure,
      pickupType: intOr(row, 'pickup_type', 0),
      dropOffType: intOr(row, 'drop_off_type', 0),
    })
  }
  flush()

  const usedStopIds = new Set<string>()
  for (const pattern of patterns) {
    for (const stop of pattern.stops) usedStopIds.add(stop.stopId)
  }
  for (const stopId of [...usedStopIds]) {
    const parent = allStops.get(stopId)?.parentStation
    if (parent) usedStopIds.add(parent)
  }
  const usedRouteIds = new Set(trips.map((t) => t.routeId))
  const usedServiceIds = new Set(trips.map((t) => t.serviceId))

  return {
    agencies,
    routes: [...allRoutes.values()].filter((r) => usedRouteIds.has(r.routeId)),
    stops: [...allStops.values()].filter((s) => usedStopIds.has(s.stopId)),
    services: allServices.filter((s) => usedServiceIds.has(s.serviceId)),
    serviceExceptions: allExceptions.filter((e) => usedServiceIds.has(e.serviceId)),
    patterns,
    trips,
    stats: { stopTimesRead, tripsRead, tripsKept: trips.length, invalid },
  }
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createRoute, z } from '@hono/zod-openapi'
import type { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'

import type {
  Journey,
  JourneyEndpoint,
  JourneyLeg,
  JourneyPlace,
  JourneyPlanner,
  JourneyStopTime,
} from '../../modules/journeys/domain/journey.js'
import { disruptionsForLeg } from '../../modules/journeys/domain/leg-disruptions.js'
import type { MatchableDisruption } from '../../modules/journeys/domain/leg-disruptions.js'
import {
  findJourneyStation,
  findStationIdsByDiva,
} from '../../modules/journeys/journey-stations-repository.js'
import type { JourneyStation } from '../../modules/journeys/journey-stations-repository.js'
import { CACHE_NAMESPACES, hashQuery } from '../../platform/cache/cache-key.js'
import { cachedJson } from '../../platform/cache/cached.js'
import type { RouteCache } from '../../platform/cache/cache-ttls.js'
import type { DB } from '../../platform/database/types.js'
import { AppError } from '../../platform/errors/app-error.js'
import { getClientIp } from '../../platform/security/client-ip.js'
import type { TrustedProxies } from '../../platform/security/client-ip.js'
import { createSharedRateLimiter } from '../../platform/security/shared-rate-limiter.js'
import { disruptionSummarySchema, toDisruptionSummary } from './disruption-summary.js'
import { errorEnvelopeSchema } from './dto.js'
import { loadLineDisruptions } from './journey-disruptions.js'
import { isoDateTimeQuerySchema } from './shared/query-params.js'

/**
 * Verbindungssuche (ADR-0056) über das Open-Data-Routing der Wiener Linien.
 * Jede Anfrage, die nicht im Cache liegt, geht an eine externe Schnittstelle;
 * deshalb ein eigenes Rate-Limit wie beim Abfahrtsmonitor (ADR-0013).
 * Start und Ziel werden nicht geloggt (der Request-Logger schreibt nur den
 * Pfad, nie die Query).
 */

/** ROUTING_ENABLED aus (ADR-0056): klare Antwort, ohne die Quelle zu fragen. */
export const routingDisabledError = () =>
  new AppError('routing_disabled', 503, 'Journey planning is not enabled on this server')

/** Die Quelle rechnet minutengenau; eine Antwort gilt für die ganze Minute. */
const JOURNEYS_CACHE_SECONDS = 30
const RATE_LIMIT_WINDOW_MS = 60_000
/** Eine Suche ist eine bewusste Handlung, kein Polling: deutlich enger als der Abfahrtsmonitor (60). */
const RATE_LIMIT_MAX_PER_WINDOW = 20

const stopTimeSchema = z.object({
  time_planned: z.string().openapi({
    description: 'Scheduled time, ISO 8601 with the Vienna offset (2026-12-21T08:58:00+01:00).',
  }),
  time_real: z.string().nullable().openapi({
    description:
      'Real-time estimate, only when the source reports one. The Wiener Linien routing currently never does, so this is null.',
  }),
})

const placeSchema = z.object({
  name: z.string(),
  station_id: z.number().int().nullable().openapi({
    description: 'Station id as in GET /v1/stations/{id}, null for addresses and unknown stops.',
  }),
  lat: z.number().nullable(),
  lon: z.number().nullable(),
  platform: z.string().nullable().openapi({
    description: 'Platform or track as signposted (`2`, `J`, `6C-D`), null when unknown.',
  }),
})

const legSchema = z.object({
  type: z.enum(['transit', 'walk']),
  line: z.string().nullable().openapi({
    description: 'Line as in the Abfahrtsmonitor (`U1`, `18`, `S7`, `WLB`); null for walks.',
  }),
  mode: z.string().nullable().openapi({
    description: 'Mode slug as in GET /v1/line-types; null for walks and unknown modes.',
  }),
  operator: z.string().nullable().openapi({
    description: 'Operator slug (`wiener-linien`, `oebb`); null for walks and other operators.',
  }),
  operator_name: z.string().nullable().openapi({
    description: 'Operator as named by the source, also for operators without a slug.',
  }),
  towards: z.string().nullable(),
  from: placeSchema,
  to: placeSchema,
  departure: stopTimeSchema,
  arrival: stopTimeSchema,
  duration_minutes: z.number().int(),
  intermediate_stops: z
    .array(
      z.object({
        place: placeSchema,
        arrival: stopTimeSchema.nullable(),
        departure: stopTimeSchema.nullable(),
      }),
    )
    .openapi({ description: 'Stops between boarding and alighting; empty for walks.' }),
  path: z.array(z.array(z.number()).length(2)).nullable().openapi({
    description:
      'Course of the ride or walk as `[lon, lat]` points (GeoJSON order); null when the source gives none.',
  }),
  exit: z
    .object({
      street: z.string().openapi({ description: 'First street after the exit.' }),
      lat: z.number(),
      lon: z.number(),
    })
    .nullable()
    .openapi({
      description:
        'Where a walk from a platform above or below street level reaches the street. Official exit names are not open data. Null for rides, walks that start at street level and when the source does not say.',
    }),
  disruption_ids: z.array(z.string()).openapi({
    description:
      'Current or announced Wiener Linien disruptions on this ride, as ids into `data.disruptions`: the message names the line, is line-wide or names a stop of this ride (elevators: only where you board or alight), and is in force during the ride. Empty for walks and other operators.',
  }),
})

const journeySchema = z.object({
  departure: stopTimeSchema,
  arrival: stopTimeSchema,
  duration_minutes: z.number().int(),
  transfers: z
    .number()
    .int()
    .openapi({ description: 'Changes between vehicles; walks do not count.' }),
  legs: z.array(legSchema).openapi({
    description: 'Rides and walks in order, including the walk when changing between rides.',
  }),
})

const endpointSchema = z
  .object({
    type: z.enum(['station', 'coordinate']),
    id: z.number().int().nullable().openapi({
      description: 'Station id for `type: station` (after resolving old ids), otherwise null.',
    }),
    name: z.string().nullable().openapi({
      description:
        'Station name; null for a coordinate (the routing service names coordinates unreliably, e.g. with the wrong district; show the place the user picked instead).',
    }),
    municipality: z.string().nullable().openapi({ description: 'Only for stations.' }),
    lat: z.number(),
    lon: z.number().openapi({
      description: 'Station position, or the coordinate as sent upstream (4 decimals).',
    }),
  })
  .openapi('JourneyEndpoint')

const journeysResponseSchema = z.object({
  data: z.object({
    from: endpointSchema,
    to: endpointSchema,
    journeys: z.array(journeySchema),
    disruptions: z.array(disruptionSummarySchema).openapi({
      description:
        'Every disruption referenced by a `legs[].disruption_ids`, once, in the form of `GET /v1/overview`.',
    }),
  }),
})

const stationIdQuery = (name: string) =>
  z.coerce
    .number()
    .int()
    .positive()
    .optional()
    .openapi({
      description: `Station id as in GET /v1/stations/{id} (\`${name}\`). Give either this or a coordinate.`,
      example: 60201198,
    })

/** Österreich mit Rand; die Quelle kennt ohnehin nur das VOR-Gebiet. */
const LAT_RANGE = [46.3, 49.1] as const
const LON_RANGE = [9.5, 17.2] as const

const coordinateQuery = (name: string, [min, max]: readonly [number, number]) =>
  z.coerce
    .number()
    .min(min)
    .max(max)
    .optional()
    .openapi({
      description: `\`${name}\` in WGS84 degrees (within Austria). Rounded to 4 decimals (about 10 m) before it is sent to Wiener Linien.`,
    })

/** ~10 m: genug für den Fußweg, kein genauer Standort (ADR-0056). */
function roundCoordinate(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

const journeysRoute = createRoute({
  method: 'get',
  path: '/v1/journeys',
  summary: 'Journeys between stations or coordinates (Wiener Linien open-data routing).',
  description:
    'Up to four journeys around `time`, between two stations or coordinates (one of `*_station` or `*_lat`+`*_lon` for each end; addresses via GET /v1/places), from the Wiener Linien open-data routing (CC BY, Wiener Linien). Covers public transport in the VOR area (Vienna, Lower Austria, Burgenland) without ÖBB regional and long-distance trains; journeys departing before `time` (or, with `arrive_by`, arriving after it) are left out. Scheduled times only. Rides of Wiener Linien carry the current disruptions that concern them.',
  request: {
    query: z.object({
      from_station: stationIdQuery('from_station'),
      from_lat: coordinateQuery('from_lat', LAT_RANGE),
      from_lon: coordinateQuery('from_lon', LON_RANGE),
      to_station: stationIdQuery('to_station'),
      to_lat: coordinateQuery('to_lat', LAT_RANGE),
      to_lon: coordinateQuery('to_lon', LON_RANGE),
      time: isoDateTimeQuerySchema('time').openapi({
        description: 'Desired departure (or arrival with `arrive_by=true`). Default: now.',
        example: '2026-12-21T09:00:00+01:00',
      }),
      arrive_by: z
        .enum(['true', 'false'])
        .default('false')
        .transform((value) => value === 'true')
        .openapi({ description: '`true`: `time` is the latest arrival instead of the departure.' }),
    }),
  },
  responses: {
    200: {
      description: 'Journeys, possibly an empty list.',
      content: { 'application/json': { schema: journeysResponseSchema } },
    },
    400: {
      description:
        'Invalid query parameters, not exactly one of station or coordinate per end, or start and destination are the same.',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
    404: {
      description: 'No such station, or the routing service does not know it.',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
    429: {
      description: 'Too many searches from this client.',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
    503: {
      description:
        'The Wiener Linien routing service is unreachable or answered unreadably (`upstream_unavailable`), or journey planning is switched off on this server (`routing_disabled`).',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
  },
})

function stopTimeDto(time: JourneyStopTime) {
  return { time_planned: time.timePlanned, time_real: time.timeReal }
}

function placeDto(place: JourneyPlace, stationIds: Map<number, number>) {
  return {
    name: place.name,
    station_id: place.diva === null ? null : (stationIds.get(Number(place.diva)) ?? null),
    lat: place.lat,
    lon: place.lon,
    platform: place.platform,
  }
}

function minutesBetween(fromIso: string, toIso: string): number {
  return Math.max(0, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 60_000))
}

type LegDto = z.infer<typeof legSchema>

type DisruptionMatcher = (leg: MatchableLegInput) => string[]
type MatchableLegInput = Omit<LegDto, 'type' | 'path' | 'exit' | 'disruption_ids'>

function legDto(
  leg: JourneyLeg,
  stationIds: Map<number, number>,
  matchDisruptions: DisruptionMatcher,
): LegDto {
  const base = {
    from: placeDto(leg.from, stationIds),
    to: placeDto(leg.to, stationIds),
    departure: stopTimeDto(leg.departure),
    arrival: stopTimeDto(leg.arrival),
  }
  if (leg.kind === 'walk') {
    return {
      type: 'walk',
      line: null,
      mode: null,
      operator: null,
      operator_name: null,
      towards: null,
      ...base,
      duration_minutes: leg.durationMinutes,
      intermediate_stops: [],
      path: leg.path,
      exit: leg.exit,
      disruption_ids: [],
    }
  }
  const transit: MatchableLegInput = {
    line: leg.line,
    mode: leg.mode,
    operator: leg.operator,
    operator_name: leg.operatorName,
    towards: leg.towards,
    ...base,
    duration_minutes: minutesBetween(leg.departure.timePlanned, leg.arrival.timePlanned),
    intermediate_stops: leg.intermediateStops.map((stop) => ({
      place: placeDto(stop.place, stationIds),
      arrival: stop.arrival ? stopTimeDto(stop.arrival) : null,
      departure: stop.departure ? stopTimeDto(stop.departure) : null,
    })),
  }
  return {
    type: 'transit',
    ...transit,
    path: leg.path,
    exit: null,
    disruption_ids: matchDisruptions(transit),
  }
}

/** Nur Fahrten der Wiener Linien: deren Störungen kennen wir, und die Liniennamen sind eindeutig. */
function wienerLinienLines(journeys: Journey[]): string[] {
  return journeys.flatMap((journey) =>
    journey.legs.flatMap((leg) =>
      leg.kind === 'transit' && leg.operator === 'wiener-linien' && leg.line !== null
        ? [leg.line]
        : [],
    ),
  )
}

function createMatcher(disruptions: readonly MatchableDisruption[]): DisruptionMatcher {
  return (leg) => {
    if (leg.operator !== 'wiener-linien' || leg.line === null || disruptions.length === 0) {
      return []
    }
    return disruptionsForLeg(
      {
        line: leg.line,
        departure: leg.departure.time_planned,
        arrival: leg.arrival.time_planned,
        boardingStationId: leg.from.station_id,
        alightingStationId: leg.to.station_id,
        intermediateStationIds: leg.intermediate_stops.map((stop) => stop.place.station_id),
      },
      disruptions,
    )
  }
}

function divasOf(journeys: Journey[]): number[] {
  const divas: number[] = []
  const add = (place: JourneyPlace) => {
    if (place.diva !== null) divas.push(Number(place.diva))
  }
  for (const journey of journeys) {
    for (const leg of journey.legs) {
      add(leg.from)
      add(leg.to)
      if (leg.kind === 'transit') leg.intermediateStops.forEach((stop) => add(stop.place))
    }
  }
  return divas
}

/** Eine Seite der Suche: genau eine Haltestelle oder eine Koordinate. */
type RequestedEnd =
  { kind: 'station'; id: number } | { kind: 'coordinate'; lat: number; lon: number }

function requestedEnd(
  side: 'from' | 'to',
  station: number | undefined,
  lat: number | undefined,
  lon: number | undefined,
): RequestedEnd {
  const hasCoordinate = lat !== undefined || lon !== undefined
  if (station !== undefined && !hasCoordinate) return { kind: 'station', id: station }
  if (station === undefined && lat !== undefined && lon !== undefined) {
    return { kind: 'coordinate', lat: roundCoordinate(lat), lon: roundCoordinate(lon) }
  }
  throw new AppError(
    'invalid_query',
    400,
    `Give either ${side}_station or both ${side}_lat and ${side}_lon`,
  )
}

function endKey(end: RequestedEnd): string {
  return end.kind === 'station' ? `s${end.id}` : `c${end.lat},${end.lon}`
}

/** Haltestelle aufgelöst; Koordinaten bleiben, wie sie sind. */
type ResolvedEnd =
  { kind: 'station'; station: JourneyStation } | Extract<RequestedEnd, { kind: 'coordinate' }>

async function resolveEnd(db: Kysely<DB>, end: RequestedEnd): Promise<ResolvedEnd> {
  if (end.kind === 'coordinate') return end
  const station = await findJourneyStation(db, end.id)
  if (!station) throw new AppError('not_found', 404, 'Station not found')
  return { kind: 'station', station }
}

function upstreamEndpoint(end: ResolvedEnd): JourneyEndpoint {
  return end.kind === 'station'
    ? { kind: 'station', diva: String(end.station.diva) }
    : { kind: 'coordinate', lat: end.lat, lon: end.lon }
}

function endpointDto(end: ResolvedEnd) {
  if (end.kind === 'station') {
    const { station } = end
    return {
      type: 'station' as const,
      id: station.id,
      name: station.name,
      municipality: station.municipality,
      lat: station.lat,
      lon: station.lon,
    }
  }
  return {
    type: 'coordinate' as const,
    id: null,
    name: null,
    municipality: null,
    lat: end.lat,
    lon: end.lon,
  }
}

export function registerJourneysRoute(
  router: OpenAPIHono,
  db: Kysely<DB>,
  planner: JourneyPlanner | null,
  trustedProxies: TrustedProxies,
  cache: RouteCache,
): void {
  const limiter = createSharedRateLimiter(
    cache.client,
    'journeys',
    RATE_LIMIT_WINDOW_MS,
    RATE_LIMIT_MAX_PER_WINDOW,
  )

  router.openapi(journeysRoute, async (c) => {
    if (planner === null) throw routingDisabledError()
    const query = c.req.valid('query')
    const fromEnd = requestedEnd('from', query.from_station, query.from_lat, query.from_lon)
    const toEnd = requestedEnd('to', query.to_station, query.to_lat, query.to_lon)
    if (endKey(fromEnd) === endKey(toEnd)) {
      throw new AppError('invalid_query', 400, 'Start and destination are the same')
    }
    const timeMs = Math.floor((query.time?.getTime() ?? Date.now()) / 60_000) * 60_000
    const clientIp = getClientIp(c, trustedProxies)

    const body = await cachedJson(
      cache.client,
      {
        namespace: CACHE_NAMESPACES.monitor,
        // v4: Strecke und Ausgang je Teilstrecke; v3: Koordinaten und neue Form von from/to (T4); v2: Störungen je Fahrt (T3)
        key: `journeys:v4:${hashQuery({
          from: endKey(fromEnd),
          to: endKey(toEnd),
          time: String(timeMs),
          arriveBy: String(query.arrive_by),
        })}`,
        ttlSeconds: JOURNEYS_CACHE_SECONDS,
        maxValueBytes: cache.ttls.maxValueBytes,
      },
      async () => {
        // Checked per caller before going upstream, like the departures proxy.
        const limit = await limiter.check(clientIp)
        if (!limit.allowed) {
          throw new AppError('rate_limited', 429, 'Too many journey searches', undefined, {
            'Retry-After': String(limit.retryAfterSeconds),
          })
        }
        const [from, to] = await Promise.all([resolveEnd(db, fromEnd), resolveEnd(db, toEnd)])
        if (from.kind === 'station' && to.kind === 'station' && from.station.id === to.station.id) {
          throw new AppError('invalid_query', 400, 'Start and destination are the same station')
        }

        const result = await planner.plan({
          from: upstreamEndpoint(from),
          to: upstreamEndpoint(to),
          time: new Date(timeMs),
          arriveBy: query.arrive_by,
        })
        if (!result.ok) {
          if (result.reason === 'unknown_place') {
            throw new AppError('not_found', 404, 'Place not known to the routing service')
          }
          throw new AppError(
            'upstream_unavailable',
            503,
            'Wiener Linien routing service is currently unreachable',
          )
        }

        // EFA legt eine Verbindung vor die gewünschte Zeit dazu, nachts auch
        // Stunden früher (live 2026-12-20: Suche 03:45, erste Verbindung 00:32).
        // Gezeigt wird nur, was zur Anfrage passt.
        const journeys = result.journeys.filter((journey) =>
          query.arrive_by
            ? Date.parse(journey.arrival.timePlanned) <= timeMs + 59_000
            : Date.parse(journey.departure.timePlanned) >= timeMs,
        )
        const [stationIds, lineDisruptions] = await Promise.all([
          findStationIdsByDiva(db, divasOf(journeys)),
          loadLineDisruptions(db, wienerLinienLines(journeys)),
        ])
        const matchDisruptions = createMatcher(lineDisruptions)
        const journeyDtos = journeys.map((journey) => ({
          departure: stopTimeDto(journey.departure),
          arrival: stopTimeDto(journey.arrival),
          duration_minutes: journey.durationMinutes,
          transfers: journey.transfers,
          legs: journey.legs.map((leg) => legDto(leg, stationIds, matchDisruptions)),
        }))
        const referenced = new Set(
          journeyDtos.flatMap((journey) => journey.legs.flatMap((leg) => leg.disruption_ids)),
        )
        return {
          data: {
            from: endpointDto(from),
            to: endpointDto(to),
            journeys: journeyDtos,
            disruptions: lineDisruptions
              .filter((disruption) => referenced.has(disruption.id))
              .map(toDisruptionSummary),
          },
        }
      },
    )
    c.header('Cache-Control', `public, max-age=${JOURNEYS_CACHE_SECONDS}`)
    return c.json(body, 200)
  })
}

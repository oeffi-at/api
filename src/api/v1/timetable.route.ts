// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createRoute, z } from '@hono/zod-openapi'
import type { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'

import { findMonitorStationWithPlatforms } from '../../modules/monitor/monitor-repository.js'
import { getStationTimetable } from '../../modules/timetable/timetable-read-repository.js'
import { CACHE_NAMESPACES, hashQuery } from '../../platform/cache/cache-key.js'
import { cachedJson } from '../../platform/cache/cached.js'
import type { RouteCache } from '../../platform/cache/cache-ttls.js'
import type { DB } from '../../platform/database/types.js'
import { AppError } from '../../platform/errors/app-error.js'
import { errorEnvelopeSchema } from './dto.js'
import { isoDateTimeQuerySchema } from './shared/query-params.js'

/**
 * Soll-Fahrplan je Haltestelle (ADR-0055): scheduled departures from the
 * Wiener Linien and ÖBB GTFS feeds, without real-time information. Unlike
 * `/departures` (live proxy to Wiener Linien) this is a database read, also
 * available for a later time and when the real-time API is down, and it is
 * the only source of ÖBB trains (S-Bahn, regional and long-distance) at a
 * station. Additive to the v1 contract.
 */

/** A minute is the resolution of every timetable; the answer is the same for a whole minute. */
const TIMETABLE_CACHE_SECONDS = 60

const operatorSchema = z.enum(['wiener-linien', 'oebb'])

const timetableDepartureSchema = z.object({
  time_planned: z.string().openapi({
    description:
      'Scheduled departure, ISO 8601 with the Vienna offset (2026-12-09T14:05:00+01:00).',
  }),
  line: z.string().openapi({
    description:
      'Line as passengers know it: Wiener Linien line name (`WLB` for the Badner Bahn), ÖBB line number for S-Bahn and regional trains (`S60`, `REX62`), otherwise the train category (`RJX`, `NJ`).',
  }),
  mode: z.string().nullable().openapi({ description: 'Mode slug as in GET /v1/line-types.' }),
  operator: operatorSchema,
  towards: z.string(),
  platform: z.string().nullable().openapi({
    description:
      'Wiener Linien: platform label of the Abfahrtsmonitor platform (as in GET /v1/stations/{id}). ÖBB: track (Gleis). Null when unknown.',
  }),
  platform_id: z.number().int().nullable().openapi({
    description: 'Abfahrtsmonitor platform id (Wiener Linien only), null when not matched.',
  }),
  train_number: z.string().nullable().openapi({
    description: 'ÖBB train number (`RJ 658`, `S 26046`); null for Wiener Linien.',
  }),
  via: z.array(z.string()).openapi({
    description:
      'ÖBB only: up to four next stations where the train stops, without this station and the destination. Empty for Wiener Linien.',
  }),
})

const coverageSchema = z.object({
  operator: operatorSchema,
  valid_from: z
    .string()
    .nullable()
    .openapi({ description: 'First day of the stored timetable (YYYY-MM-DD).' }),
  valid_to: z
    .string()
    .nullable()
    .openapi({ description: 'Last day of the stored timetable (YYYY-MM-DD).' }),
  covers_requested_day: z.boolean().openapi({
    description:
      'False when the requested day is outside the stored timetable — e.g. right after the timetable change in December, before the new feed is published. Departures are then missing, not absent.',
  }),
})

const timetableResponseSchema = z.object({
  data: z.object({
    station: z.object({ id: z.number().int(), name: z.string(), municipality: z.string() }),
    departures: z.array(timetableDepartureSchema),
    coverage: z.array(coverageSchema).openapi({
      description: 'One entry per stored timetable (filtered by `operator`).',
    }),
  }),
})

const timetableRoute = createRoute({
  method: 'get',
  path: '/v1/stations/{id}/timetable',
  summary:
    'Scheduled departures at a station from the Wiener Linien and ÖBB timetables (no real-time data).',
  description:
    'Departures from `from` (default: now) for `duration_minutes`, sorted by time. Arrivals at the last stop and stops without boarding are left out. Sources: Wiener Linien GTFS (CC BY 4.0, Stadt Wien – data.wien.gv.at) and ÖBB Soll-Fahrplan GTFS (CC BY 4.0, ÖBB-Personenverkehr AG); ÖBB trips are only stored when they stop in Vienna or at another Abfahrtsmonitor station.',
  request: {
    params: z.object({
      id: z.coerce
        .number()
        .int()
        .openapi({
          param: { name: 'id', in: 'path', required: true },
          type: 'integer',
          example: 60201349,
        }),
    }),
    query: z.object({
      from: isoDateTimeQuerySchema('from'),
      duration_minutes: z.coerce.number().int().min(1).max(1440).default(240).openapi({
        description: 'Length of the time window in minutes (1–1440, default 240).',
      }),
      limit: z.coerce.number().int().min(1).max(100).default(20).openapi({
        description: 'Maximum number of departures (1–100, default 20).',
      }),
      operator: operatorSchema.optional().openapi({
        description: 'Only one timetable: `wiener-linien` or `oebb`.',
      }),
    }),
  },
  responses: {
    200: {
      description: 'Scheduled departures.',
      content: { 'application/json': { schema: timetableResponseSchema } },
    },
    400: {
      description: 'Invalid query parameters.',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
    404: {
      description: 'No such station.',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
  },
})

export function registerTimetableRoute(
  router: OpenAPIHono,
  db: Kysely<DB>,
  cache: RouteCache,
): void {
  router.openapi(timetableRoute, async (c) => {
    const { id } = c.req.valid('param')
    const query = c.req.valid('query')
    const fromMs = Math.floor((query.from?.getTime() ?? Date.now()) / 60_000) * 60_000
    const body = await cachedJson(
      cache.client,
      {
        namespace: CACHE_NAMESPACES.monitor,
        key: `timetable:v1:${id}:${hashQuery({
          from: String(fromMs),
          duration: String(query.duration_minutes),
          limit: String(query.limit),
          operator: query.operator ?? '',
        })}`,
        ttlSeconds: TIMETABLE_CACHE_SECONDS,
        maxValueBytes: cache.ttls.maxValueBytes,
      },
      async () => {
        const station = await findMonitorStationWithPlatforms(db, id)
        if (!station) throw new AppError('not_found', 404, 'Station not found')
        const timetable = await getStationTimetable(db, {
          stationId: station.id,
          fromMs,
          horizonMinutes: query.duration_minutes,
          limit: query.limit,
          operator: query.operator,
        })
        return {
          data: {
            station: { id: station.id, name: station.name, municipality: station.municipality },
            departures: timetable.departures.map((d) => ({
              time_planned: d.timePlanned,
              line: d.line,
              mode: d.mode,
              operator: d.operator,
              towards: d.towards,
              platform: d.platform,
              platform_id: d.platformId,
              train_number: d.trainNumber,
              via: d.via,
            })),
            coverage: timetable.coverage.map((entry) => ({
              operator: entry.operator,
              valid_from: entry.validFrom,
              valid_to: entry.validTo,
              covers_requested_day: entry.coversRequestedDay,
            })),
          },
        }
      },
    )
    c.header('Cache-Control', `public, max-age=${TIMETABLE_CACHE_SECONDS}`)
    return c.json(body, 200)
  })
}

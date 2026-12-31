// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createRoute, z } from '@hono/zod-openapi'
import type { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'

import type { PlaceFinder } from '../../modules/journeys/domain/place.js'
import { findStationIdsByDiva } from '../../modules/journeys/journey-stations-repository.js'
import { CACHE_NAMESPACES, hashQuery } from '../../platform/cache/cache-key.js'
import { cachedJson } from '../../platform/cache/cached.js'
import type { RouteCache } from '../../platform/cache/cache-ttls.js'
import type { DB } from '../../platform/database/types.js'
import { AppError } from '../../platform/errors/app-error.js'
import { getClientIp } from '../../platform/security/client-ip.js'
import type { TrustedProxies } from '../../platform/security/client-ip.js'
import { createSharedRateLimiter } from '../../platform/security/shared-rate-limiter.js'
import { errorEnvelopeSchema } from './dto.js'
import { routingDisabledError } from './journeys.route.js'

/**
 * Namenssuche für Start und Ziel der Verbindungssuche (ADR-0056, T4) über den
 * Stopfinder der Wiener Linien: Haltestellen, Straßen und Adressen. Der
 * Suchtext geht an die Quelle; im Cache steht er nur als Hash, geloggt wird
 * er nie (der Request-Logger schreibt nur den Pfad).
 */

/** Orte ändern sich selten; gleiche Eingaben beim Tippen treffen den Cache. */
const PLACES_CACHE_SECONDS = 300
const RATE_LIMIT_WINDOW_MS = 60_000
/** Suche beim Tippen: mehr als bei Verbindungen (20), so viel wie beim Abfahrtsmonitor. */
const RATE_LIMIT_MAX_PER_WINDOW = 60
const MIN_QUERY_LENGTH = 3
const MAX_QUERY_LENGTH = 100

const placeSchema = z
  .object({
    type: z.enum(['station', 'street', 'address']),
    name: z.string().openapi({
      description: 'Name without the municipality (`Mariahilfer Straße 10`, `Stephansplatz`).',
    }),
    locality: z.string().nullable().openapi({ description: 'Municipality, e.g. `Wien`.' }),
    station_id: z.number().int().nullable().openapi({
      description:
        'For `type: station`: station id as in GET /v1/stations/{id}; null for stops outside our station directory (search those by `lat`/`lon`).',
    }),
    lat: z.number(),
    lon: z.number(),
  })
  .openapi('Place')

const placesResponseSchema = z.object({ data: z.array(placeSchema) })

const placesRoute = createRoute({
  method: 'get',
  path: '/v1/places',
  summary: 'Stops, streets and addresses for a journey search.',
  description: `Up to ten places matching \`q\`, best match first, from the Wiener Linien open-data routing (CC BY, Wiener Linien), VOR area. No points of interest. Use \`station_id\` (stations) or \`lat\`/\`lon\` as start or destination in GET /v1/journeys.`,
  request: {
    query: z.object({
      q: z.string().trim().min(MIN_QUERY_LENGTH).max(MAX_QUERY_LENGTH).openapi({
        description: 'Search text, 3 to 100 characters.',
        example: 'Mariahilfer Straße 10',
      }),
    }),
  },
  responses: {
    200: {
      description: 'Places, possibly an empty list.',
      content: { 'application/json': { schema: placesResponseSchema } },
    },
    400: {
      description: 'Missing, too short or too long `q`.',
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

export function registerPlacesRoute(
  router: OpenAPIHono,
  db: Kysely<DB>,
  finder: PlaceFinder | null,
  trustedProxies: TrustedProxies,
  cache: RouteCache,
): void {
  const limiter = createSharedRateLimiter(
    cache.client,
    'places',
    RATE_LIMIT_WINDOW_MS,
    RATE_LIMIT_MAX_PER_WINDOW,
  )

  router.openapi(placesRoute, async (c) => {
    if (finder === null) throw routingDisabledError()
    const text = c.req.valid('query').q.replace(/\s+/g, ' ')
    const clientIp = getClientIp(c, trustedProxies)
    const body = await cachedJson(
      cache.client,
      {
        namespace: CACHE_NAMESPACES.monitor,
        key: `places:v1:${hashQuery({ q: text.toLocaleLowerCase('de-AT') })}`,
        ttlSeconds: PLACES_CACHE_SECONDS,
        maxValueBytes: cache.ttls.maxValueBytes,
      },
      async () => {
        const limit = await limiter.check(clientIp)
        if (!limit.allowed) {
          throw new AppError('rate_limited', 429, 'Too many place searches', undefined, {
            'Retry-After': String(limit.retryAfterSeconds),
          })
        }
        const result = await finder.findPlaces(text)
        if (!result.ok) {
          throw new AppError(
            'upstream_unavailable',
            503,
            'Wiener Linien routing service is currently unreachable',
          )
        }
        const stationIds = await findStationIdsByDiva(
          db,
          result.places.flatMap((place) => (place.diva === null ? [] : [Number(place.diva)])),
        )
        return {
          data: result.places.map((place) => ({
            type: place.kind,
            name: place.name,
            locality: place.locality,
            station_id: place.diva === null ? null : (stationIds.get(Number(place.diva)) ?? null),
            lat: place.lat,
            lon: place.lon,
          })),
        }
      },
    )
    c.header('Cache-Control', `public, max-age=${PLACES_CACHE_SECONDS}`)
    return c.json(body, 200)
  })
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createRoute, z } from '@hono/zod-openapi'
import type { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'

import {
  recordSourceSuccess,
  recordSourceError,
} from '../../modules/source-health/source-status.js'
import { MONITOR_REALTIME_SOURCE } from '../../modules/monitor/domain/realtime-status.js'
import { listDisruptions } from '../../modules/disruptions/disruptions-read-repository.js'
import type { DisruptionListItem } from '../../modules/disruptions/disruptions-read-repository.js'
import {
  findMonitorStationWithPlatforms,
  listMonitorStationDirectory,
  searchMonitorStations,
} from '../../modules/monitor/monitor-repository.js'
import { CACHE_NAMESPACES, hashQuery } from '../../platform/cache/cache-key.js'
import { stationSearchWords } from '../../modules/monitor/station-search.js'
import { cachedJson } from '../../platform/cache/cached.js'
import { createLocalTtlCache } from '../../platform/cache/local-ttl-cache.js'
import type { RouteCache } from '../../platform/cache/cache-ttls.js'
import type { DB } from '../../platform/database/types.js'
import { AppError } from '../../platform/errors/app-error.js'
import { getClientIp } from '../../platform/security/client-ip.js'
import type { TrustedProxies } from '../../platform/security/client-ip.js'
import { createSharedRateLimiter } from '../../platform/security/shared-rate-limiter.js'
import type { WienerLinienMonitorRealtimeClient } from '../../providers/wiener-linien/monitor-realtime-client.js'
import { resolveStationScope } from './station-scope.js'
import { disruptionSchema, resolveLocationScopes, toPublicDisruption } from './disruption-model.js'
import { MAX_PER_PAGE, errorEnvelopeSchema } from './dto.js'
import { registerDeprecatedAlias } from './shared/deprecation.js'
import { lineRouteRoute, registerLineRouteRoute } from './line-route.route.js'

/**
 * Abfahrtsmonitor ("Spätere Phasen", commissioned 2026-08-17, WL-only —
 * see docs/adr/0013-monitor-stop-identity.md). Endpoints include static
 * stop search and details (own DB, `monitor_stations`), a live departures proxy
 * (no DB write, direct pass-through to Wiener Linien's own real-time API
 * per request — see monitor-realtime-client.ts), and a station-scoped
 * disruptions query (see docs/adr/0023-monitor-station-disruption-correlation.md)
 * that reuses the canonical /v1/disruptions read path rather than adding a
 * new provider-specific one.
 *
 * Rate-limited like POST /v1/disruptions/{id}/confirmations (ADR-0012) —
 * the departures endpoint fans out to a real external API on every call,
 * so unlike every other GET endpoint in this API it has a real abuse/cost
 * concern (hammering Wiener Linien's own service through us). The new
 * disruptions endpoint shares the same limiter budget for simplicity, even
 * though it is a plain DB read with no comparable external cost.
 *
 * Nachtrag 2026-09-06 (ADR-0013-Nachtrag): die Abfahrten waren bislang
 * ausdrücklich "never cached". Mit dem optionalen Redis (ADR-0021) liegt
 * jetzt ein sehr kurzer Cache davor — Default 15 Sekunden, per
 * CACHE_TTL_MONITOR_DEPARTURES_SECONDS=0 abschaltbar. Wiener Linien
 * aktualisiert seinen Feed etwa alle 30 Sekunden, die Anzeige wird dadurch
 * also nicht spürbar älter, die Last gegen deren Live-API aber deutlich
 * kleiner. Die Haltestellensuche ist nahezu statisch und wird länger
 * gehalten.
 */

const RATE_LIMIT_WINDOW_MS = 60_000
/**
 * Pro Client und Endpunkt. Gezählt wird nur, was tatsächlich Arbeit auslöst
 * (Cache-Miss → Datenbank bzw. Wiener-Linien-Upstream); Cache-Treffer sind
 * frei. Eine Seite mit mehreren Anzeigen derselben Station (/widgets) fragt
 * sonst bei jedem Reload dieselben Cache-Einträge mehrfach ab und läuft in
 * 429.
 */
const RATE_LIMIT_MAX_PER_WINDOW = 60

/** Upper bound for the process-local departures cache (see registerMonitorRoute). */
const LOCAL_DEPARTURES_MAX_STATIONS = 500

/** Haltestellen-ID im Pfad: als Ganzzahl dokumentiert, Pflichtangabe (ADR-0054, S5). */
const stationIdParamSchema = z.coerce
  .number()
  .int()
  .openapi({
    param: { name: 'id', in: 'path', required: true },
    type: 'integer',
    example: 1001,
  })

const stationSearchResultSchema = z
  .object({
    id: z.number().int(),
    name: z.string(),
    municipality: z.string(),
    lat: z.number(),
    lon: z.number(),
  })
  .openapi('MonitorStationSearchResult')

const searchResponseSchema = z.object({ data: z.array(stationSearchResultSchema) })

const stationDirectoryEntrySchema = stationSearchResultSchema
  .extend({ lines: z.array(z.string()) })
  .openapi('MonitorStationDirectoryEntry')

const stationDirectoryRoute = createRoute({
  method: 'get',
  path: '/v1/stations/directory',
  summary: 'Public station directory for private client-side distance calculation.',
  responses: {
    200: {
      description: 'All visible stations and served lines; accepts no user location.',
      content: {
        'application/json': {
          schema: z.object({ data: z.array(stationDirectoryEntrySchema) }),
        },
      },
    },
  },
})

const stationDetailsResponseSchema = z.object({
  data: z.object({
    station: z.object({ id: z.number().int(), name: z.string(), municipality: z.string() }),
    platforms: z.array(
      z.object({
        id: z.number().int(),
        rbl: z.number().int(),
        line_name: z.string(),
        direction: z.string(),
        platform_label: z.string().nullable(),
      }),
    ),
  }),
})

const stationDetailsRoute = createRoute({
  method: 'get',
  path: '/v1/stations/{id}',
  summary: 'Static station and platform data, independent of Wiener Linien live availability.',
  request: { params: z.object({ id: stationIdParamSchema }) },
  responses: {
    200: {
      description: 'Station and platforms from the static directory; no live departures.',
      content: { 'application/json': { schema: stationDetailsResponseSchema } },
    },
    404: {
      description: 'No such station.',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
  },
})

const departureSchema = z.object({
  towards: z.string(),
  barrier_free: z.boolean(),
  air_conditioned: z.boolean().nullable().openapi({
    description:
      'Whether the vehicle serving this departure is air-conditioned (Wiener Linien `vehicle.cooling`). Null when the source reports no vehicle information for this departure.',
  }),
  countdown: z.number(),
  time_planned: z.string(),
  time_real: z.string().nullable(),
})

const platformSchema = z.object({
  id: z.number().int(),
  rbl: z.number().int(),
  line_name: z.string(),
  direction: z.string(),
  platform_label: z.string().nullable(),
  departures: z.array(departureSchema),
})

const departuresResponseSchema = z.object({
  data: z.object({
    station: z.object({ id: z.number().int(), name: z.string(), municipality: z.string() }),
    platforms: z.array(platformSchema),
  }),
})

const searchRoute = createRoute({
  method: 'get',
  path: '/v1/stations',
  summary: 'Search Abfahrtsmonitor stations by name or municipality (Wiener Linien only).',
  description:
    'Every query word must appear in the station name or start the municipality ("baden" finds the stations in Baden bei Wien). Case, umlauts (ä/ae/a), ß/ss and punctuation are ignored. A station in the municipality "Wien" is only found through its name; other municipalities match by prefix, so "wien" also finds stations in Wiener Neudorf. Stations whose name starts with the query come first. At most 20 results.',
  request: { query: z.object({ q: z.string().min(1) }) },
  responses: {
    200: {
      description: 'Matching stations.',
      content: { 'application/json': { schema: searchResponseSchema } },
    },
    400: {
      description: 'Invalid query parameters.',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
  },
})

const departuresRoute = createRoute({
  method: 'get',
  path: '/v1/stations/{id}/departures',
  summary:
    'Live departures for every platform at a station — proxies Wiener Linien in real time, never cached.',
  request: { params: z.object({ id: stationIdParamSchema }) },
  responses: {
    200: {
      description: 'Live departures, grouped by platform.',
      content: { 'application/json': { schema: departuresResponseSchema } },
    },
    404: {
      description: 'No such station, or Wiener Linien is currently unreachable.',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
    429: {
      description: 'Too many requests from this client.',
      headers: z.object({
        'Retry-After': z.string().openapi({
          description:
            'Seconds until the current rate-limit window ends and requests are accepted again (integer, at least 1).',
          example: '42',
        }),
      }),
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
  },
})

const stationDisruptionsResponseSchema = z.object({ data: z.array(disruptionSchema) })

const stationDisruptionsRoute = createRoute({
  method: 'get',
  path: '/v1/stations/{id}/disruptions',
  summary:
    "Active disruptions relevant to a specific Abfahrtsmonitor station — line-wide messages plus any message naming one of this station's own platforms, excluding messages that explicitly name a different stop.",
  request: { params: z.object({ id: stationIdParamSchema }) },
  responses: {
    200: {
      description: 'Disruptions relevant to this station, same shape as GET /v1/disruptions.',
      content: { 'application/json': { schema: stationDisruptionsResponseSchema } },
    },
    404: {
      description: 'No such station.',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
    429: {
      description: 'Too many requests from this client.',
      headers: z.object({
        'Retry-After': z.string().openapi({
          description:
            'Seconds until the current rate-limit window ends and requests are accepted again (integer, at least 1).',
          example: '42',
        }),
      }),
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
  },
})

/**
 * A departure belongs to a board when both carry the same WL `LineID` or the
 * same line name (case-insensitive). Matching by name alone silently dropped
 * every Badner Bahn departure while the static directory spelled it `LB` and
 * the live monitor `WLB` (ADR-0048); the name stays as a second criterion so
 * boards without a usable id keep working exactly as before.
 */
export function departureBelongsToPlatform(
  departure: { lineName: string; wlLineId: number | null },
  platform: { lineName: string; wlLineId: number | null },
): boolean {
  if (departure.wlLineId !== null && departure.wlLineId === platform.wlLineId) {
    return true
  }
  return departure.lineName.trim().toUpperCase() === platform.lineName.trim().toUpperCase()
}

export function registerMonitorRoute(
  router: OpenAPIHono,
  db: Kysely<DB>,
  realtimeClient: WienerLinienMonitorRealtimeClient,
  trustedProxies: TrustedProxies,
  cache: RouteCache,
): void {
  const departuresLimiter = createSharedRateLimiter(
    cache.client,
    'monitor-departures',
    RATE_LIMIT_WINDOW_MS,
    RATE_LIMIT_MAX_PER_WINDOW,
  )
  // Without Redis (ADR-0021: optional) `cachedJson` below stores nothing, and
  // every client poll of a station became its own request to Wiener Linien.
  // This process-local stand-in keeps a station's answer for the same TTL and
  // lets concurrent polls share one upstream request. With Redis it stays off.
  const departuresTtlMs = cache.ttls.monitorDeparturesSeconds * 1000
  type DeparturesBody = Awaited<ReturnType<typeof loadDepartures>>
  const localDepartures =
    !cache.client.enabled && departuresTtlMs > 0
      ? createLocalTtlCache<DeparturesBody>({
          ttlMs: departuresTtlMs,
          maxEntries: LOCAL_DEPARTURES_MAX_STATIONS,
        })
      : null

  const disruptionsLimiter = createSharedRateLimiter(
    cache.client,
    'monitor-disruptions',
    RATE_LIMIT_WINDOW_MS,
    RATE_LIMIT_MAX_PER_WINDOW,
  )

  router.openapi(searchRoute, async (c) => {
    const query = c.req.valid('query')
    const body = await cachedJson(
      cache.client,
      {
        namespace: CACHE_NAMESPACES.monitor,
        // Normalized words, so "Schönbrunn" and "schoenbrunn" share one entry.
        key: `search:v2:${hashQuery({ q: stationSearchWords(query.q).join(' ') })}`,
        ttlSeconds: cache.ttls.referenceSeconds,
        maxValueBytes: cache.ttls.maxValueBytes,
      },
      async () => ({ data: await searchMonitorStations(db, query.q, 20) }),
    )
    return c.json(body, 200)
  })

  router.openapi(stationDirectoryRoute, async (c) => {
    const body = await cachedJson(
      cache.client,
      {
        namespace: CACHE_NAMESPACES.monitor,
        key: 'station-directory:v1',
        ttlSeconds: cache.ttls.referenceSeconds,
        maxValueBytes: cache.ttls.maxValueBytes,
      },
      async () => ({ data: await listMonitorStationDirectory(db) }),
    )
    c.header('Cache-Control', 'public, max-age=' + cache.ttls.referenceSeconds)
    return c.json(body, 200)
  })

  router.openapi(stationDetailsRoute, async (c) => {
    const { id } = c.req.valid('param')
    // Keyed by the requested id, resolved only inside the producer: a cache
    // hit must not need PostgreSQL, so Redis can still answer during a
    // database outage (ADR-0021). A legacy id and its DIVA therefore get
    // separate entries — acceptable for the transition mapping (ADR-0033).
    const body = await cachedJson(
      cache.client,
      {
        namespace: CACHE_NAMESPACES.monitor,
        key: `station:v3:${id}`,
        ttlSeconds: cache.ttls.referenceSeconds,
        maxValueBytes: cache.ttls.maxValueBytes,
      },
      async () => {
        const station = await findMonitorStationWithPlatforms(db, id)
        if (!station) throw new AppError('not_found', 404, 'Station not found')
        return {
          data: {
            station: { id: station.id, name: station.name, municipality: station.municipality },
            platforms: station.platforms.map((platform) => ({
              id: platform.id,
              rbl: platform.rbl,
              line_name: platform.lineName,
              direction: platform.direction,
              platform_label: platform.platformLabel,
            })),
          },
        }
      },
    )
    return c.json(body, 200)
  })

  router.openapi(departuresRoute, async (c) => {
    const clientIp = getClientIp(c, trustedProxies)

    const { id } = c.req.valid('param')

    // Nur die erfolgreiche Abfrage wird gecacht: ein Fehlschlag gegen die
    // WL-Live-API (null) ist genau der Zustand, den man beim nächsten
    // Versuch neu prüfen will, nicht 15 Sekunden festhalten. Die Station
    // wird erst im Producer aufgelöst — siehe station details oben.
    const body = await cachedJson(
      cache.client,
      {
        namespace: CACHE_NAMESPACES.monitor,
        key: `departures:v3:${id}`,
        ttlSeconds: cache.ttls.monitorDeparturesSeconds,
        maxValueBytes: cache.ttls.maxValueBytes,
      },
      async () => {
        const localKey = String(id)
        const local = localDepartures?.peek(localKey)
        if (local) {
          return local
        }
        // Checked per caller, before joining a shared upstream request: one
        // client's 429 must never be handed to another client.
        const limit = await departuresLimiter.check(clientIp)
        if (!limit.allowed) {
          throw new AppError('rate_limited', 429, 'Too many monitor requests', undefined, {
            'Retry-After': String(limit.retryAfterSeconds),
          })
        }
        return localDepartures
          ? localDepartures.load(localKey, () => loadDepartures(id))
          : loadDepartures(id)
      },
    )

    return c.json(body, 200)
  })

  async function loadDepartures(id: number) {
    const station = await findMonitorStationWithPlatforms(db, id)
    if (!station) {
      throw new AppError('not_found', 404, 'Station not found')
    }

    // The static directory has one row per line/platform assignment, so
    // multiple rows at a stop can share the same physical RBL. Request
    // each RBL only once; more importantly, do not attach the RBL's
    // complete multi-line live response to every one of those rows.
    const rbls = [...new Set(station.platforms.map((p) => p.rbl))]
    const departures = await realtimeClient.fetchDepartures(rbls)
    // Only a real upstream request says anything about live availability.
    // Cached departures and stations without platforms do not refresh it.
    if (rbls.length > 0) {
      try {
        if (departures === null) {
          await recordSourceError(
            db,
            MONITOR_REALTIME_SOURCE,
            'wiener-linien',
            'Die Schnittstelle der Wiener Linien für Live-Abfahrtszeiten ist derzeit nicht erreichbar.',
          )
        } else {
          await recordSourceSuccess(db, MONITOR_REALTIME_SOURCE, 'wiener-linien')
        }
      } catch (error) {
        // Health bookkeeping must not break a successful departure response.
        console.error('Recording monitor live availability failed:', error)
      }
    }
    if (departures === null) {
      throw new AppError(
        'not_found',
        404,
        'Wiener Linien real-time monitor is currently unreachable',
      )
    }

    const departuresByRbl = new Map<number, typeof departures>()
    for (const departure of departures) {
      const list = departuresByRbl.get(departure.rbl) ?? []
      list.push(departure)
      departuresByRbl.set(departure.rbl, list)
    }

    return {
      data: {
        station: { id: station.id, name: station.name, municipality: station.municipality },
        platforms: station.platforms.map((platform) => ({
          id: platform.id,
          rbl: platform.rbl,
          line_name: platform.lineName,
          direction: platform.direction,
          platform_label: platform.platformLabel,
          departures: (departuresByRbl.get(platform.rbl) ?? [])
            .filter((departure) => departureBelongsToPlatform(departure, platform))
            .map((departure) => ({
              towards: departure.towards,
              barrier_free: departure.barrierFree,
              air_conditioned: departure.airConditioned,
              countdown: departure.countdown,
              time_planned: departure.timePlanned,
              time_real: departure.timeReal,
            })),
        })),
      },
    }
  }

  router.openapi(stationDisruptionsRoute, async (c) => {
    const clientIp = getClientIp(c, trustedProxies)

    const { id } = c.req.valid('param')

    // Station resolved inside the producer — see station details above.
    const body = await cachedJson(
      cache.client,
      {
        namespace: CACHE_NAMESPACES.monitor,
        key: `disruptions:v9:${id}`, // v9: `stop_notice.group` also names an earlier notice (ADR-0044 Nachtrag 2026-12-02); v8: `related` order and repeat fields (ADR-0040 Nachtrag 2026-11); v7: `stop_notice.group` from the parent (ADR-0044 Nachtrag); v6: `stop_notice` (ADR-0044); v5: `source_url` (ADR-0042)
        ttlSeconds: cache.ttls.disruptionsSeconds,
        maxValueBytes: cache.ttls.maxValueBytes,
      },
      async () => {
        const limit = await disruptionsLimiter.check(clientIp)
        if (!limit.allowed) {
          throw new AppError('rate_limited', 429, 'Too many monitor requests', undefined, {
            'Retry-After': String(limit.retryAfterSeconds),
          })
        }
        // `rbls` narrows the station's line-wide result down to messages
        // that either don't name a specific stop at all, or name one of
        // *this* station's own RBLs (see stationScopePredicate).
        const scope = await resolveStationScope(db, id)
        if (!scope) {
          throw new AppError('not_found', 404, 'Station not found')
        }
        const { lineIds, rbls } = scope

        // This endpoint returns the complete relevant set as a flat list
        // (like /departures, no pagination contract) — a fixed single page
        // would silently drop anything past MAX_PER_PAGE at an unlucky
        // multi-line station with an unusually high number of active
        // disruptions, with no signal to the caller that more exist. Loop pages instead; each page is already
        // narrowed by relatedStopRbls, so this never re-fetches more than
        // the endpoint actually needs to return.
        const allItems: DisruptionListItem[] = []
        let page = 1
        for (;;) {
          const { items } = await listDisruptions(db, {
            status: 'active',
            provider: 'wiener-linien',
            lineIds,
            relatedStopRbls: rbls,
            skipTotal: true,
            page,
            perPage: MAX_PER_PAGE,
          })
          allItems.push(...items)
          if (items.length < MAX_PER_PAGE) break
          page += 1
        }
        // This endpoint's whole point is per-station RBL correlation
        // (ADR-0023) — an item here having resolved to THIS station is
        // exactly the case location_scope/affected_stations exist to
        // report; leaving it at the "line"/[] default would misrepresent
        // a stop-specific alert as line-wide to any generic consumer of
        // the shared disruptionSchema shape.
        const locationByItem = await resolveLocationScopes(db, allItems)
        return {
          data: allItems.map((item) => toPublicDisruption(item, locationByItem.get(item.id))),
        }
      },
    )

    return c.json(body, 200)
  })

  registerLineRouteRoute(router, db, cache)

  // ADR-0054 (Phase 4, S6/S7): the stations and the line route moved out of
  // /v1/monitor. The old paths stay as deprecated aliases until the sunset.
  registerDeprecatedAlias(router, searchRoute, '/v1/monitor/stations', 'searchStationsLegacy')
  registerDeprecatedAlias(
    router,
    stationDirectoryRoute,
    '/v1/monitor/stations/directory',
    'listStationDirectoryLegacy',
  )
  registerDeprecatedAlias(
    router,
    stationDetailsRoute,
    '/v1/monitor/stations/{id}',
    'getStationLegacy',
  )
  registerDeprecatedAlias(
    router,
    departuresRoute,
    '/v1/monitor/stations/{id}/departures',
    'listStationDeparturesLegacy',
  )
  registerDeprecatedAlias(
    router,
    stationDisruptionsRoute,
    '/v1/monitor/stations/{id}/disruptions',
    'listStationDisruptionsLegacy',
  )
  registerDeprecatedAlias(
    router,
    lineRouteRoute,
    '/v1/monitor/lines/{line}/route',
    'getLineRouteLegacy',
  )
}

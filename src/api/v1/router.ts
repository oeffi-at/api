// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'

import type { CacheClient } from '../../platform/cache/cache-client.js'
import type { CacheTtls } from '../../platform/cache/cache-ttls.js'
import type { DB } from '../../platform/database/types.js'
import { AppError } from '../../platform/errors/app-error.js'
import type { TrustedProxies } from '../../platform/security/client-ip.js'
import { registerCategoriesRoute } from './categories.route.js'
import { registerConfirmationsRoute } from './confirmations.route.js'
import { registerContextRoute } from './context.route.js'
import type { WeatherContextConfig } from './context.route.js'
import { registerDisruptionStatsRoute } from './disruption-stats.route.js'
import { registerDisruptionsRoutes } from './disruptions.route.js'
import { registerEditorialNoticesRoute } from './editorial-notices.route.js'
import { registerFeedsRoutes } from './feeds.route.js'
import type { FeedConfig } from './feeds.route.js'
import { registerHealthRoute } from './health.route.js'
import { registerLineTypesRoute } from './line-types.route.js'
import { registerLinesRoute } from './lines.route.js'
import { registerMapRoute } from './map.route.js'
import { registerMediaRoute } from './media.route.js'
import { registerMonitorRoute } from './monitor.route.js'
import { registerOperatorsRoute } from './operators.route.js'
import { registerOverviewRoute } from './overview.route.js'
import { registerTimetableRoute } from './timetable.route.js'
import { registerJourneysRoute } from './journeys.route.js'
import { registerPlacesRoute } from './places.route.js'
import { withRoutingSourceStatus } from '../../modules/journeys/routing-source-status.js'
import { WienerLinienMonitorRealtimeClient } from '../../providers/wiener-linien/monitor-realtime-client.js'
import type { MonitorRealtimeConfig } from '../../providers/wiener-linien/monitor-realtime-client.js'
import { WienerLinienRoutingClient } from '../../providers/wiener-linien/routing-client.js'
import type { RoutingClientConfig } from '../../providers/wiener-linien/routing-client.js'

export interface V1RouterDeps {
  /** Only needed by the context route's `weather` field — see context.route.ts. */
  weather: WeatherContextConfig
  /** Only needed by the monitor route (GET /v1/monitor/*) — see monitor.route.ts. */
  monitorRealtime: MonitorRealtimeConfig
  /** GET /v1/journeys — Open-Data-Routing der Wiener Linien, siehe journeys.route.ts (ADR-0056). */
  routing: RoutingClientConfig
  /** ROUTING_ENABLED: aus → beide Endpunkte 503 ohne Aufruf der Quelle. */
  routingEnabled: boolean
  /** Whose forwarding headers may be believed — see platform/security/client-ip.ts. */
  trustedProxies: TrustedProxies
  /** Optionaler Redis-Cache — No-Op-Client, wenn REDIS_URL nicht gesetzt ist (ADR-0021). */
  cache: CacheClient
  /** TTLs je Endpunkt-Familie (siehe CACHE_TTL_* in platform/config/env.ts). */
  cacheTtls: CacheTtls
  /**
   * Provider, die aus jeder GET /v1/disruptions*-Antwort ausgeblendet
   * werden — aktuell nur `['oebb']`, solange OEBB_ENABLED (siehe
   * platform/config/env.ts) `false` ist. Leeres Array = nichts ausgeblendet.
   */
  disabledProviders: string[]
  /** GET /v1/feeds/* — public site/API origins for links, see feeds.route.ts. */
  feeds: FeedConfig
}

/**
 * All /v1 routes are defined via @hono/zod-openapi's createRoute(), so the
 * OpenAPI document (src/platform/openapi/generate.ts) is generated directly
 * from this router rather than hand-maintained separately.
 */
export function createV1Router(db: Kysely<DB>, deps: V1RouterDeps): OpenAPIHono {
  const router = new OpenAPIHono({
    // Without a hook, @hono/zod-openapi answers a failed request-schema
    // validation with its own raw `{success:false, error:<ZodError>}` body
    // — bypassing app/error-handler.ts and contradicting the
    // `errorEnvelopeSchema` the routes document for 400 (ADR-0006's
    // uniform envelope). Routing it through AppError makes every rejected
    // request, whichever parameter tripped it, look like every other error
    // this API returns.
    defaultHook: (result) => {
      if (result.success) {
        return
      }
      const isQuery = result.target === 'query'
      throw new AppError(
        isQuery ? 'invalid_query' : 'invalid_request',
        400,
        isQuery ? 'Invalid query parameters' : `Invalid request ${result.target}`,
        {
          issues: result.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
      )
    },
  })

  const cache = { client: deps.cache, ttls: deps.cacheTtls }

  registerHealthRoute(router, db)
  // Before the disruptions routes, so `/v1/disruptions/stats` is never
  // matched as `/v1/disruptions/{id}`.
  registerDisruptionStatsRoute(router, db, cache, deps.trustedProxies, deps.disabledProviders)
  registerDisruptionsRoutes(router, db, cache, deps.disabledProviders)
  registerEditorialNoticesRoute(router, db)
  registerFeedsRoutes(router, db, cache, deps.feeds, deps.disabledProviders)
  registerConfirmationsRoute(router, db, deps.trustedProxies, cache, deps.disabledProviders)
  registerCategoriesRoute(router, db, cache)
  registerOperatorsRoute(router, db, cache)
  registerLinesRoute(router, db, cache)
  registerLineTypesRoute(router, db, cache)
  registerContextRoute(router, db, deps.weather, cache, deps.disabledProviders, deps.routingEnabled)
  registerOverviewRoute(
    router,
    db,
    deps.weather,
    cache,
    deps.disabledProviders,
    deps.routingEnabled,
  )
  registerMediaRoute(router, db)
  registerMapRoute(router, db, cache)
  registerMonitorRoute(
    router,
    db,
    new WienerLinienMonitorRealtimeClient(deps.monitorRealtime),
    deps.trustedProxies,
    cache,
  )
  registerTimetableRoute(router, db, cache)
  const routing = deps.routingEnabled
    ? withRoutingSourceStatus(db, new WienerLinienRoutingClient(deps.routing))
    : null
  registerJourneysRoute(router, db, routing, deps.trustedProxies, cache)
  registerPlacesRoute(router, db, routing, deps.trustedProxies, cache)

  return router
}

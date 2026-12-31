// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import { compress } from 'hono/compress'
import { cors } from 'hono/cors'
import { requestId } from 'hono/request-id'
import type { RequestIdVariables } from 'hono/request-id'
import type { Kysely } from 'kysely'
import type { Logger } from 'pino'

import { buildOpenApiDocument } from '../api/v1/openapi-document.js'
import { createV1Router } from '../api/v1/router.js'
import { createNoopCache } from '../platform/cache/noop-cache.js'
import type { CacheClient } from '../platform/cache/cache-client.js'
import { DEFAULT_CACHE_TTLS } from '../platform/cache/cache-ttls.js'
import type { CacheTtls } from '../platform/cache/cache-ttls.js'
import type { WeatherContextConfig } from '../api/v1/context.route.js'
import type { FeedConfig } from '../api/v1/feeds.route.js'
import type { DB } from '../platform/database/types.js'
import type { MonitorRealtimeConfig } from '../providers/wiener-linien/monitor-realtime-client.js'
import type { RoutingClientConfig } from '../providers/wiener-linien/routing-client.js'
import { DEFAULT_TRUSTED_PROXY_IPS, createTrustedProxies } from '../platform/security/client-ip.js'
import { buildErrorEnvelope } from '../platform/errors/envelope.js'
import { registerDocsRoutes } from './docs.route.js'
import { createErrorHandler } from './error-handler.js'
import { createRequestLogger } from './request-logger.js'
import type { Notifier } from '../platform/notifications/notifier.js'

/**
 * Same default as ALLOWED_ORIGINS in platform/config/env.ts — callers that
 * don't care (tests) can omit `allowedOrigins`. Both the Unicode and
 * Punycode form of the IDN domain are listed; see env.ts's comment for why
 * (real browsers send the Punycode form, Hono's cors() does an exact
 * string match).
 */
const DEFAULT_ALLOWED_ORIGINS = ['https://wien.öffi.at', 'https://wien.xn--ffi-rna.at']

/** Same default as PUBLIC_SITE_URL in platform/config/env.ts — callers that don't care (tests) can omit `feeds`. */
const DEFAULT_FEED_CONFIG: FeedConfig = { siteUrl: 'https://wien.xn--ffi-rna.at' }

/** Same defaults as GEOSPHERE_STATION_ID/GEOSPHERE_HOT_THRESHOLD_CELSIUS in platform/config/env.ts — callers that don't care (tests) can omit `weather`. */
const DEFAULT_WEATHER_CONFIG: WeatherContextConfig = {
  stationId: '11035',
  hotThresholdCelsius: 30.0,
}

/** Same default as WL_MONITOR_REALTIME_BASE_URL/HTTP_* in platform/config/env.ts — callers that don't care (tests) can omit `monitorRealtime`. */
const DEFAULT_MONITOR_REALTIME_CONFIG: MonitorRealtimeConfig = {
  baseUrl: 'https://www.wienerlinien.at/ogd_realtime/monitor',
  connectTimeoutMs: 5_000,
  totalTimeoutMs: 15_000,
  maxBytes: 5 * 1024 * 1024,
}

/** Same default as WL_ROUTING_BASE_URL/HTTP_* in platform/config/env.ts. */
const DEFAULT_ROUTING_CONFIG: RoutingClientConfig = {
  baseUrl: 'https://www.wienerlinien.at/ogd_routing/XML_TRIP_REQUEST2',
  connectTimeoutMs: 5_000,
  totalTimeoutMs: 15_000,
  maxBytes: 5 * 1024 * 1024,
}

export interface AppDeps {
  db: Kysely<DB>
  logger: Logger
  /** CORS-erlaubte Origins (siehe ALLOWED_ORIGINS in platform/config/env.ts). */
  allowedOrigins?: string[]
  /** GET /v1/context's `weather` field — see api/v1/context.route.ts. */
  weather?: WeatherContextConfig
  /** GET /v1/monitor/* — see api/v1/monitor.route.ts. */
  monitorRealtime?: MonitorRealtimeConfig
  /** GET /v1/journeys — see api/v1/journeys.route.ts. */
  routing?: RoutingClientConfig
  /** ROUTING_ENABLED; default `false` (Verbindungssuche aus). */
  routingEnabled?: boolean
  /**
   * Whose X-Forwarded-For/X-Real-IP may be believed for rate limiting and
   * confirmation dedup (siehe TRUSTED_PROXY_IPS in platform/config/env.ts).
   * Built once here rather than per route, and validated eagerly so a bad
   * value fails at startup.
   */
  trustedProxyIps?: string[]
  /**
   * Optionaler Redis-Cache (platform/cache/, ADR-0021). Fehlt er — Tests,
   * oder eine Produktion ohne gesetzte REDIS_URL —, tritt der No-Op-Client
   * an seine Stelle und jede Route verhält sich exakt wie vorher.
   */
  cache?: CacheClient
  /** TTLs je Endpunkt-Familie (siehe CACHE_TTL_* in platform/config/env.ts). */
  cacheTtls?: CacheTtls
  /**
   * Betriebs-Benachrichtigungen (ADR-0022). Fehlt er — Tests, oder eine
   * Produktion ohne gesetztes NOTIFY_TRANSPORT —, wird nichts verschickt.
   */
  notifier?: Notifier
  /**
   * Schalter für die ÖBB-Verkehrsmeldungen-Quelle (siehe OEBB_ENABLED in
   * platform/config/env.ts, ADR-0042) — Default `true`, auch in Tests, die
   * dieses Feld weglassen. `false` blendet provider:"oebb" aus jeder
   * öffentlichen Antwort aus, ohne bereits importierte Zeilen zu löschen
   * (ADR-0026).
   */
  oebbEnabled?: boolean
  /** GET /v1/feeds/* (ADR-0036) — see PUBLIC_SITE_URL/PUBLIC_API_URL in platform/config/env.ts. */
  feeds?: FeedConfig
  /** Swagger-Oberfläche unter /docs (API_DOCS_ENABLED, siehe docs.route.ts); default `false`. */
  docsEnabled?: boolean
}

type AppEnv = { Variables: RequestIdVariables }

/**
 * Security-Header für jede Antwort, auch Fehler, 304 und CORS-Preflights.
 * Die API liefert JSON, XML-Feeds und gespiegelte Bilder, nie eine Seite,
 * die geskriptet oder eingerahmt werden soll: `default-src 'none'` und
 * `frame-ancestors 'none'` gelten deshalb pauschal. Einzige Ausnahme ist die
 * Swagger-Oberfläche, die ihre eigene CSP setzt (docs.route.ts). Eine CSP
 * wirkt nur auf Dokumente, nicht auf ein `<img>` oder `fetch()` von
 * wien.öffi.at aus.
 * HSTS ohne `includeSubDomains`: andere Subdomains (etwa die Statusseite)
 * entscheiden das selbst. `Cross-Origin-Resource-Policy` bleibt bewusst
 * weg, Feedreader und fremde Einbettungen laden Bilder von hier.
 */
const SECURITY_HEADERS: Record<string, string> = {
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
}

function securityHeaders(): MiddlewareHandler {
  return async (c, next) => {
    await next()
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      if (name === 'Content-Security-Policy' && c.res.headers.has(name)) continue
      c.res.headers.set(name, value)
    }
  }
}

export function createApp(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>()

  app.use('*', requestId())
  app.use('*', securityHeaders())
  app.use('*', createRequestLogger(deps.logger))
  // Die API ist rein lesend und ohne Auth (keine Credentials/Cookies) —
  // ein einfacher Origin-Allowlist-Check genügt, siehe ALLOWED_ORIGINS.
  app.use('*', cors({ origin: deps.allowedOrigins ?? DEFAULT_ALLOWED_ORIGINS }))
  // Große Antworten komprimieren (siehe ADR-0011) — GET /v1/map
  // ist mit Abstand die größte Antwort (mehrere MB unkomprimiertes GeoJSON
  // für das volle Wiener-Linien-Netz, siehe docs/adr/0011-static-data-scope-and-map-endpoint.md).
  // Standardschwelle 1024 Bytes: kleine Antworten (z. B. /v1/health) bleiben
  // unangetastet.
  app.use('*', compress())

  // Routes declare their own /v1 prefix (see api/v1/health.route.ts) rather
  // than relying on the mount prefix here: Hono's .route(prefix, subApp)
  // composition does not retroactively prefix the subApp's own OpenAPI path
  // metadata, which would otherwise make the generated document (and its
  // CI drift check) silently omit the real public path.
  const v1 = createV1Router(deps.db, {
    weather: deps.weather ?? DEFAULT_WEATHER_CONFIG,
    monitorRealtime: deps.monitorRealtime ?? DEFAULT_MONITOR_REALTIME_CONFIG,
    routing: deps.routing ?? DEFAULT_ROUTING_CONFIG,
    routingEnabled: deps.routingEnabled ?? false,
    trustedProxies: createTrustedProxies(deps.trustedProxyIps ?? DEFAULT_TRUSTED_PROXY_IPS),
    cache: deps.cache ?? createNoopCache(),
    cacheTtls: deps.cacheTtls ?? DEFAULT_CACHE_TTLS,
    disabledProviders: (deps.oebbEnabled ?? true) ? [] : ['oebb'],
    feeds: deps.feeds ?? DEFAULT_FEED_CONFIG,
  })
  app.route('/', v1)
  if (deps.docsEnabled) {
    registerDocsRoutes(app, buildOpenApiDocument(v1))
  }

  app.onError(createErrorHandler(deps.logger, deps.notifier))
  // Keeps unmatched routes on the same uniform envelope as thrown errors
  // (ADR-0006) instead of Hono's plain-text default 404.
  app.notFound((c) => c.json(buildErrorEnvelope('not_found', 'Not Found'), 404))

  return app
}

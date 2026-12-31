// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createRoute, z } from '@hono/zod-openapi'
import { createHash } from 'node:crypto'
import type { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'

// Same import-attribute pattern already used by health.route.ts's own
// `version` field — reused here rather than re-fetching GET /v1/health
// separately just to show one string on /status (oeffi).
import pkg from '../../../package.json' with { type: 'json' }
import {
  MONITOR_REALTIME_SOURCE,
  monitorRealtimeStatus,
} from '../../modules/monitor/domain/realtime-status.js'
import { ROUTING_SOURCE } from '../../modules/journeys/routing-source-status.js'
import { getMapRevision } from '../../modules/map/map-repository.js'
import { listSourceStatuses } from '../../modules/source-health/source-status.js'
import { findWeather } from '../../modules/weather/weather-repository.js'
import { CACHE_NAMESPACES, disabledProvidersKeyPart } from '../../platform/cache/cache-key.js'
import { cachedJson } from '../../platform/cache/cached.js'
import type { RouteCache } from '../../platform/cache/cache-ttls.js'
import type { DB } from '../../platform/database/types.js'

/**
 * GET /v1/context — cheap polling endpoint,
 * mirroring legacy's /context that the frontend already polls every 30s. `static_data` is still always reported
 * as "no import run yet" until `pnpm job:import:wiener-linien-static` has
 * run for the first time. `oebb` reflects real ImportRun/SourceStatus
 * rows once `pnpm job:import:oebb` has run (Phase 5, module 1 —
 * docs/adr/0009-oebb-category-and-state-mapping.md). `weather` reflects
 * the real GeoSphere cache once `pnpm job:weather` has run (Phase 5,
 * module 2 — docs/adr/0010-weather-context-shape.md); its field shape is a
 * deliberate v1 design, not a port of the frontend's own (unverified) `WeatherInfo` type. `map_revision` reflects
 * the real static-network revision once that same job has run (Phase 5,
 * module 3 — docs/adr/0011-static-data-scope-and-map-endpoint.md); same
 * revision GET /v1/map uses for its ETag, so a client can compare this
 * cheap field before deciding whether to refetch the (much larger) map
 * payload. `monitor_static` reflects the Abfahrtsmonitor's WL-only
 * Haltestellen-/Steig-Verzeichnis once `pnpm job:import:wiener-linien-monitor-static`
 * has run (see docs/adr/0013-monitor-stop-identity.md) — the live
 * departure proxy itself (`GET /v1/monitor/stations/{id}/departures`)
 * reports its most recent actual upstream attempt as `monitor_realtime`.
 * After two minutes without an observation its availability is unknown.
 * Context polling itself never triggers additional requests to Wiener Linien.
 *
 * `revision` changes only when disruption data actually changes — a hash
 * over the most recent change timestamp and active count, satisfying the
 * same "stable unless something real changed" guarantee as legacy's
 * ContextRevisionTest. Deliberately does
 * NOT factor in weather or the map (matches that test's "unabhängig für
 * ÖBB" precedent of scoping revision to disruption data only) — both
 * already expose their own freshness via dedicated fields/`sources[]`.
 */

const KNOWN_SOURCES = [
  'wl_traffic',
  'wl_news',
  'oebb',
  'static_data',
  'weather',
  'monitor_static',
  MONITOR_REALTIME_SOURCE,
  ROUTING_SOURCE,
] as const

const sourceStatusSchema = z.object({
  source: z.string(),
  status: z.enum(['ok', 'stale', 'error', 'disabled']),
  last_success_at: z.string().nullable(),
  last_attempt_at: z.string().nullable(),
  message: z.string().nullable(),
})

const weatherSchema = z
  .object({
    station: z.string(),
    temperature_c: z.number(),
    observed_at: z.string(),
    fetched_at: z.string(),
    is_hot: z.boolean(),
    status: z.enum(['ok', 'stale', 'error']),
  })
  .nullable()
  .openapi('ContextWeather')

export const contextSchema = z.object({
  revision: z.string(),
  server_time: z.string(),
  sources: z.array(sourceStatusSchema),
  weather: weatherSchema,
  map_revision: z.string().nullable(),
  /** package.json's version — same value GET /v1/health already reports, surfaced here too so a poller doesn't need a second request just to show it (e.g. oeffi's /status page). */
  api_version: z.string().openapi({ example: '0.1.0' }),
})

const responseSchema = z.object({ data: contextSchema })

async function buildRevision(
  db: Kysely<DB>,
  disabledProviders: readonly string[],
): Promise<string> {
  let query = db
    .selectFrom('disruptions')
    .select(({ fn }) => [
      fn.max('last_changed_at').as('max_changed'),
      fn.count<string>('id').as('count'),
    ])
    .where('status', '=', 'active')
  // Same exclusion as GET /v1/disruptions (disruptions-read-repository.ts's
  // excludedProviders) — a hidden provider's changes must not be able to
  // move a revision that's supposed to represent the publicly visible set
  // (this query used to count every active row).
  if (disabledProviders.length > 0) {
    query = query.where('provider_id', 'not in', disabledProviders)
  }
  const row = await query.executeTakeFirst()

  const input = `${row?.max_changed?.toISOString() ?? 'none'}:${row?.count ?? '0'}`
  return createHash('sha256').update(input).digest('hex').slice(0, 16)
}

const getRoute = createRoute({
  method: 'get',
  path: '/v1/context',
  summary: 'Cheap polling endpoint: data revision + per-source status.',
  responses: {
    200: {
      description: 'Current context.',
      content: { 'application/json': { schema: responseSchema } },
    },
  },
})

export interface WeatherContextConfig {
  stationId: string
  hotThresholdCelsius: number
}

export type ContextData = z.infer<typeof contextSchema>

/**
 * Lädt den Kontext (gecacht, `server_time` frisch) — geteilt von
 * GET /v1/context und GET /v1/overview (ADR-0051), damit beide dieselbe
 * Revision und denselben Cache-Eintrag sehen.
 */
export function createContextLoader(
  db: Kysely<DB>,
  weatherConfig: WeatherContextConfig,
  cache: RouteCache,
  disabledProviders: string[] = [],
  /** Verbindungssuche (ROUTING_ENABLED); aus → Quelle `routing_wiener_linien` ist `disabled`. */
  routingEnabled = false,
): () => Promise<ContextData> {
  /**
   * Vier Abfragen plus ein SHA-256 — pro Poll, und das Frontend pollt alle
   * 30 Sekunden je offenem Tab. Der Cache ist hier bewusst sehr kurz
   * (Default 10 s): er soll die Last vieler paralleler Clients bündeln,
   * nicht eine Änderung verzögern.
   */
  async function buildBody(): Promise<z.infer<typeof contextSchema>> {
    const [statuses, revision, weatherRow, mapRevision] = await Promise.all([
      listSourceStatuses(db),
      buildRevision(db, disabledProviders),
      findWeather(db, weatherConfig.stationId),
      getMapRevision(db),
    ])
    const statusBySource = new Map(statuses.map((s) => [s.source, s]))

    // Ein deaktivierter Kill-Switch (OEBB_ENABLED) macht die Quelle nicht
    // unsichtbar, sondern explizit "disabled" — weder ok/stale/error, damit
    // /status sie neutral statt als Warnung/Fehler zeigen kann. `source`
    // entspricht hier direkt dem provider_id-Wert (z. B. 'oebb'); für die
    // beiden WL-Quellen ('wl_traffic'/'wl_news') greift dieser Zweig nie,
    // da nur 'oebb' je in disabledProviders steht (app.ts).
    const sources = KNOWN_SOURCES.map((source) => {
      if (disabledProviders.includes(source) || (source === ROUTING_SOURCE && !routingEnabled)) {
        return {
          source,
          status: 'disabled' as const,
          last_success_at: null,
          last_attempt_at: null,
          message: null,
        }
      }
      const found = statusBySource.get(source)
      if (source === MONITOR_REALTIME_SOURCE) return monitorRealtimeStatus(found)
      // Nur durch Suchen gespeist (wie monitor_realtime): ohne Suche bleibt der
      // zuletzt beobachtete Zustand stehen, statt nach einer Frist zu veralten.
      if (source === ROUTING_SOURCE && !found) {
        return {
          source,
          status: 'stale' as const,
          last_success_at: null,
          last_attempt_at: null,
          message: 'Noch keine Verbindungssuche erfasst.',
        }
      }
      if (found) {
        return {
          source,
          status: found.status,
          last_success_at: found.lastSuccessAt ? found.lastSuccessAt.toISOString() : null,
          last_attempt_at: found.lastAttemptAt ? found.lastAttemptAt.toISOString() : null,
          message: found.message,
        }
      }
      return {
        source,
        status: 'stale' as const,
        last_success_at: null,
        last_attempt_at: null,
        message: 'Noch kein Importlauf erfasst',
      }
    })

    // null until the first successful `pnpm job:weather` run ever wrote a
    // usable reading (fresh install, or a station that has only ever
    // failed) — never fabricated, mirrors legacy's currentForApi() null
    // guard.
    const weather =
      weatherRow && weatherRow.temperatureC !== null && weatherRow.observedAt !== null
        ? {
            station: weatherRow.station,
            temperature_c: weatherRow.temperatureC,
            observed_at: weatherRow.observedAt.toISOString(),
            fetched_at: weatherRow.fetchedAt.toISOString(),
            is_hot: weatherRow.temperatureC >= weatherConfig.hotThresholdCelsius,
            status: weatherRow.status,
          }
        : null

    return {
      revision,
      // Platzhalter: `server_time` wird beim Ausliefern immer neu gesetzt
      // (siehe unten) — käme es aus dem Cache, stünde die Uhr für die Dauer
      // der TTL still.
      server_time: '',
      sources,
      weather,
      map_revision: mapRevision,
      api_version: pkg.version,
    }
  }

  return async () => {
    const data = await cachedJson(
      cache.client,
      {
        namespace: CACHE_NAMESPACES.context,
        key: `context:${disabledProvidersKeyPart(disabledProviders)}`,
        ttlSeconds: cache.ttls.contextSeconds,
        maxValueBytes: cache.ttls.maxValueBytes,
      },
      buildBody,
    )
    return { ...data, server_time: new Date().toISOString() }
  }
}

export function registerContextRoute(
  router: OpenAPIHono,
  db: Kysely<DB>,
  weatherConfig: WeatherContextConfig,
  cache: RouteCache,
  disabledProviders: string[] = [],
  routingEnabled = false,
): void {
  const loadContext = createContextLoader(
    db,
    weatherConfig,
    cache,
    disabledProviders,
    routingEnabled,
  )
  router.openapi(getRoute, async (c) => c.json({ data: await loadContext() }, 200))
}

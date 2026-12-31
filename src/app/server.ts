// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { serve } from '@hono/node-server'
import type { ServerType } from '@hono/node-server'

import { closeCache, createCacheClient } from '../platform/cache/cache-client.js'
import { loadConfig } from '../platform/config/env.js'
import { closeDb, createDb } from '../platform/database/db.js'
import { createLogger } from '../platform/logging/logger.js'
import { loadMailConfig } from '../platform/notifications/mail-config.js'
import { createNotifier } from '../platform/notifications/notifier.js'
import { createApp } from './app.js'
import { startHealthWatchdog } from './health-watchdog.js'

const config = loadConfig()
const logger = createLogger(config)
// Nur der API-Prozess bekommt ein Statement-Timeout (DB_STATEMENT_TIMEOUT_MS).
const db = createDb(
  config,
  config.DB_STATEMENT_TIMEOUT_MS > 0 ? { statement_timeout: config.DB_STATEMENT_TIMEOUT_MS } : {},
)
// Ohne REDIS_URL ein No-Op-Client — die App verhält sich dann exakt wie
// vor ADR-0021. Ein nicht erreichbarer Redis blockiert den Start nicht.
const cache = await createCacheClient(
  {
    redisUrl: config.REDIS_URL,
    database: config.REDIS_DATABASE,
    keyPrefix: config.REDIS_KEY_PREFIX,
    commandTimeoutMs: config.CACHE_COMMAND_TIMEOUT_MS,
  },
  logger,
)
// Ohne NOTIFY_TRANSPORT deaktiviert; ist der Transport gesetzt, aber
// unvollständig konfiguriert, bricht loadMailConfig hier hart ab, statt
// eine Alarmierung vorzutäuschen, auf die man sich dann verlässt.
const notifier = createNotifier({ db, logger, config: loadMailConfig() })

const app = createApp({
  db,
  logger,
  allowedOrigins: config.ALLOWED_ORIGINS,
  trustedProxyIps: config.TRUSTED_PROXY_IPS,
  weather: {
    stationId: config.GEOSPHERE_STATION_ID,
    hotThresholdCelsius: config.GEOSPHERE_HOT_THRESHOLD_CELSIUS,
  },
  monitorRealtime: {
    baseUrl: config.WL_MONITOR_REALTIME_BASE_URL,
    connectTimeoutMs: config.HTTP_CONNECT_TIMEOUT_MS,
    totalTimeoutMs: config.HTTP_TOTAL_TIMEOUT_MS,
    maxBytes: config.HTTP_MAX_RESPONSE_BYTES,
  },
  routing: {
    baseUrl: config.WL_ROUTING_BASE_URL,
    connectTimeoutMs: config.HTTP_CONNECT_TIMEOUT_MS,
    totalTimeoutMs: config.HTTP_TOTAL_TIMEOUT_MS,
    maxBytes: config.HTTP_MAX_RESPONSE_BYTES,
  },
  routingEnabled: config.ROUTING_ENABLED,
  oebbEnabled: config.OEBB_ENABLED,
  docsEnabled: config.API_DOCS_ENABLED,
  feeds: { siteUrl: config.PUBLIC_SITE_URL, apiUrl: config.PUBLIC_API_URL },
  cache,
  cacheTtls: {
    contextSeconds: config.CACHE_TTL_CONTEXT_SECONDS,
    disruptionsSeconds: config.CACHE_TTL_DISRUPTIONS_SECONDS,
    referenceSeconds: config.CACHE_TTL_REFERENCE_SECONDS,
    mapSeconds: config.CACHE_TTL_MAP_SECONDS,
    monitorDeparturesSeconds: config.CACHE_TTL_MONITOR_DEPARTURES_SECONDS,
    maxValueBytes: config.CACHE_MAX_VALUE_BYTES,
    maxMapValueBytes: config.CACHE_MAX_MAP_VALUE_BYTES,
  },
  notifier,
})

const server: ServerType = serve({ fetch: app.fetch, port: config.PORT }, (info) => {
  logger.info({ port: info.port }, 'server listening')
})

const stopHealthWatchdog = startHealthWatchdog({
  db,
  logger,
  notifier,
  intervalMs: config.HEALTH_CHECK_INTERVAL_MS,
  // Solange der Kill-Switch aus ist, läuft der ÖBB-Import absichtlich nicht
  // (dieselbe Ausnahme wie in jobs/report-import-health.ts).
  excludedSources: config.OEBB_ENABLED ? [] : ['oebb'],
})

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, 'shutting down')
  stopHealthWatchdog()
  server.close()
  await closeCache(cache)
  await closeDb(db)
  process.exit(0)
}

process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))

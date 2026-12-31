// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { pathToFileURL } from 'node:url'

import { bumpCacheNamespaces } from '../platform/cache/job-cache.js'
import { loadConfig } from '../platform/config/env.js'
import { withAdvisoryLock } from '../platform/database/advisory-lock.js'
import { closeDb, createDb } from '../platform/database/db.js'
import { createLogger } from '../platform/logging/logger.js'
import { WienerLinienMonitorStaticProvider } from '../providers/wiener-linien/monitor-static-client.js'
import { WL_MONITOR_STATIC_LOCK_KEY } from './wiener-linien-lock-keys.js'
import { runMonitorStaticImportJob } from './run-monitor-static-import.js'

/**
 * `pnpm job:import:wiener-linien-monitor-static` — Abfahrtsmonitor stop
 * directory (stations + platforms/RBLs) import from Wiener Linien's Open
 * Data CSVs. Low-frequency, same cadence reasoning as
 * import-wiener-linien-static.ts (the directory barely changes day-to-day
 * — daily/weekly cron is plenty, unlike the live monitor endpoint itself,
 * which is queried per-request, never imported/cached — see
 * api/v1/monitor.route.ts). Also imported by run-daily-imports.ts (see
 * import-wiener-linien.ts for why `main` is exported under a unique,
 * guarded name).
 */
export async function runWienerLinienMonitorStaticImport(): Promise<void> {
  const config = loadConfig()
  const logger = createLogger(config)
  const db = createDb(config, { max: 3 })

  try {
    const outcome = await withAdvisoryLock(db, WL_MONITOR_STATIC_LOCK_KEY, () =>
      runMonitorStaticImportJob({
        db,
        logger,
        provider: new WienerLinienMonitorStaticProvider({
          stationsCsvUrl: config.WL_MONITOR_STATIONS_CSV_URL,
          stopsCsvUrl: config.WL_MONITOR_STOPS_CSV_URL,
          platformsCsvUrl: config.WL_MONITOR_PLATFORMS_CSV_URL,
          linesCsvUrl: config.WL_MONITOR_LINES_CSV_URL,
          routesCsvUrl: config.WL_MONITOR_ROUTES_CSV_URL,
          connectTimeoutMs: config.HTTP_CONNECT_TIMEOUT_MS,
          totalTimeoutMs: config.WL_STATIC_DATA_TOTAL_TIMEOUT_MS,
          maxBytes: config.WL_STATIC_DATA_MAX_RESPONSE_BYTES,
        }),
        importRunRetentionDays: config.IMPORT_RUN_RETENTION_DAYS,
        deletionGuardMaxRatio: config.MONITOR_STATIC_DELETION_GUARD_MAX_RATIO,
      }),
    )

    if (outcome === 'locked') {
      logger.warn('monitor static import already running, aborting now')
      return
    }

    // Der API-Prozess ist ein anderer Prozess als dieser Cronjob — er
    // erfährt von neuen Daten nur, weil hier die Namensraum-Version steigt
    // (platform/cache/cache-key.ts). `context` immer, auch bei
    // stale/error: GET /v1/context zeigt den Quellenstatus, und der ändert
    // sich bei jedem Versuch (last_attempt_at). Ohne REDIS_URL ein No-Op.
    await bumpCacheNamespaces(config, logger, [
      'context',
      ...(outcome === 'success' ? ['monitor'] : []),
    ])
    if (outcome !== 'success') {
      process.exitCode = 1
    }
  } finally {
    await closeDb(db)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runWienerLinienMonitorStaticImport().catch((err: unknown) => {
    console.error(err)
    process.exitCode = 1
  })
}

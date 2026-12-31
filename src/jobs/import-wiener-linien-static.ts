// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { pathToFileURL } from 'node:url'

import { bumpCacheNamespaces } from '../platform/cache/job-cache.js'
import { loadConfig } from '../platform/config/env.js'
import { withAdvisoryLock } from '../platform/database/advisory-lock.js'
import { closeDb, createDb } from '../platform/database/db.js'
import { createLogger } from '../platform/logging/logger.js'
import { WienerLinienStaticDataProvider } from '../providers/wiener-linien/static-data-client.js'
import { WL_STATIC_DATA_LOCK_KEY } from './wiener-linien-lock-keys.js'
import { runStaticDataImportJob } from './run-static-data-import.js'

/**
 * `pnpm job:import:wiener-linien-static` — static network data (stops +
 * line geometry) import from Vienna's Open Data WFS feeds. Standalone CLI
 * entrypoint invoked on a schedule — a low-frequency job (the network barely changes
 * day-to-day; a daily or weekly cadence is plenty, unlike the 1–10-minute
 * cadence of the real-time disruption/weather jobs). Also imported by
 * run-daily-imports.ts (see import-wiener-linien.ts for why `main` is
 * exported under a unique, guarded name).
 */
export async function runWienerLinienStaticImport(): Promise<void> {
  const config = loadConfig()
  const logger = createLogger(config)
  const db = createDb(config, { max: 3 })

  try {
    const outcome = await withAdvisoryLock(db, WL_STATIC_DATA_LOCK_KEY, () =>
      runStaticDataImportJob({
        db,
        logger,
        provider: new WienerLinienStaticDataProvider({
          linesWfsUrl: config.WL_STATIC_LINES_WFS_URL,
          stationsWfsUrl: config.WL_STATIC_STATIONS_WFS_URL,
          connectTimeoutMs: config.HTTP_CONNECT_TIMEOUT_MS,
          totalTimeoutMs: config.WL_STATIC_DATA_TOTAL_TIMEOUT_MS,
          maxBytes: config.WL_STATIC_DATA_MAX_RESPONSE_BYTES,
          onFetchFailed: (feed, failure) => {
            logger.warn(
              { source: 'static_data', feed, ...failure },
              'static data WFS feed could not be downloaded after all retries',
            )
          },
          onIncomplete: (feed, reason) => {
            logger.warn(
              { source: 'static_data', feed, reason },
              'static data WFS feed is incomplete, rejecting the whole batch',
            )
          },
        }),
        importRunRetentionDays: config.IMPORT_RUN_RETENTION_DAYS,
        deletionGuardMaxRatio: config.STATIC_DATA_DELETION_GUARD_MAX_RATIO,
      }),
    )

    if (outcome === 'locked') {
      logger.warn('static data import already running, aborting now')
      return
    }

    // Der API-Prozess ist ein anderer Prozess als dieser Cronjob — er
    // erfährt von neuen Daten nur, weil hier die Namensraum-Version steigt
    // (platform/cache/cache-key.ts). `context` immer, auch bei
    // stale/error: GET /v1/context zeigt den Quellenstatus, und der ändert
    // sich bei jedem Versuch (last_attempt_at). Ohne REDIS_URL ein No-Op.
    await bumpCacheNamespaces(config, logger, [
      'context',
      ...(outcome === 'success' ? ['reference'] : []),
    ])
    if (outcome !== 'success') {
      process.exitCode = 1
    }
  } finally {
    await closeDb(db)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runWienerLinienStaticImport().catch((err: unknown) => {
    console.error(err)
    process.exitCode = 1
  })
}

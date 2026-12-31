// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { pathToFileURL } from 'node:url'

import { bumpCacheNamespaces } from '../platform/cache/job-cache.js'
import { loadConfig } from '../platform/config/env.js'
import { withAdvisoryLock } from '../platform/database/advisory-lock.js'
import { closeDb, createDb } from '../platform/database/db.js'
import { createLogger } from '../platform/logging/logger.js'
import { mvoClientFromConfig } from '../providers/mvo/mvo-client.js'
import { MVO_STATIONS_LOCK_KEY } from './mvo-lock-keys.js'
import { enforceMvoStationsAge, runMvoStationsImportJob } from './run-mvo-stations-import.js'

/**
 * `pnpm job:import:mvo-stations` — the Austrian station register of the
 * Mobilitätsverbünde (ADR-0057, Task 4c). Also part of run-daily-imports.ts,
 * after the Wiener Linien directory. Imports only with MVO_STATIONS_ENABLED
 * `true` and MVO_USERNAME/MVO_PASSWORD set; otherwise it only applies the
 * age limit (L1) to stations imported earlier.
 */
export async function runMvoStationsImport(): Promise<void> {
  const config = loadConfig()
  const logger = createLogger(config)
  const client = config.MVO_STATIONS_ENABLED ? mvoClientFromConfig(config) : null
  if (!config.MVO_STATIONS_ENABLED) {
    logger.info('MVO station import disabled (MVO_STATIONS_ENABLED)')
  } else if (!client) {
    logger.warn('MVO station import enabled, but MVO_USERNAME/MVO_PASSWORD are missing')
  }

  const db = createDb(config, { max: 3 })
  try {
    const outcome = await withAdvisoryLock(db, MVO_STATIONS_LOCK_KEY, async () => {
      if (client) {
        return runMvoStationsImportJob({
          db,
          logger,
          client,
          maxVersionAgeDays: config.MVO_MAX_VERSION_AGE_DAYS,
          importRunRetentionDays: config.IMPORT_RUN_RETENTION_DAYS,
        })
      }
      // L1 holds while the import is off, too: stations imported earlier
      // disappear once their version is past the age limit.
      const aged = await enforceMvoStationsAge({
        db,
        logger,
        maxVersionAgeDays: config.MVO_MAX_VERSION_AGE_DAYS,
      })
      return aged ? 'hidden' : 'off'
    })
    if (outcome === 'locked') {
      logger.warn('MVO station import already running, aborting now')
      return
    }
    if (outcome === 'off') return
    // Stations of other regions are not public before Task 6, but the source
    // status in GET /v1/context changes with every attempt.
    await bumpCacheNamespaces(config, logger, [
      'context',
      ...(outcome === 'success' || outcome === 'hidden' ? ['monitor'] : []),
    ])
    if (outcome === 'stale' || outcome === 'error') {
      process.exitCode = 1
    }
  } finally {
    await closeDb(db)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runMvoStationsImport().catch((err: unknown) => {
    console.error(err)
    process.exitCode = 1
  })
}

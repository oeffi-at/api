// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { pathToFileURL } from 'node:url'

import { bumpCacheNamespaces } from '../platform/cache/job-cache.js'
import { loadConfig } from '../platform/config/env.js'
import { withAdvisoryLock } from '../platform/database/advisory-lock.js'
import { closeDb, createDb } from '../platform/database/db.js'
import { safeDownloadToFile } from '../platform/http/safe-http-client.js'
import { createLogger } from '../platform/logging/logger.js'
import { localDate } from '../providers/gtfs/gtfs-time.js'
import { TIMETABLE_FEED_KEYS, profileFor } from '../modules/timetable/domain/feed-profiles.js'
import type { TimetableFeedKey } from '../modules/timetable/domain/feed-profiles.js'
import { runTimetableImportJob } from './run-timetable-import.js'
import type { TimetableImportOutcome } from './run-timetable-import.js'
import { TIMETABLE_LOCK_KEY } from './timetable-lock-keys.js'

/**
 * `pnpm job:import:timetable` — Soll-Fahrplan aus GTFS (ADR-0055), Wiener
 * Linien and ÖBB one after another. Daily is plenty: both feeds change a
 * few times a year and are only downloaded when their ETag/Last-Modified
 * changed. Also part of run-daily-imports.ts, after the Abfahrtsmonitor
 * directory import whose stations the timetable links to.
 */
export async function runTimetableImport(): Promise<void> {
  const config = loadConfig()
  const logger = createLogger(config)
  const keys = config.TIMETABLE_FEEDS.filter((key): key is TimetableFeedKey =>
    (TIMETABLE_FEED_KEYS as readonly string[]).includes(key),
  )
  if (keys.length === 0) {
    logger.info('timetable import disabled (TIMETABLE_FEEDS empty)')
    return
  }
  const feedUrls: Record<TimetableFeedKey, string> = {
    'wiener-linien': config.TIMETABLE_WL_GTFS_URL,
    oebb: config.TIMETABLE_OEBB_GTFS_URL,
  }
  const db = createDb(config, { max: 3 })

  try {
    const outcomes = await withAdvisoryLock(db, TIMETABLE_LOCK_KEY, async () => {
      const results: TimetableImportOutcome[] = []
      for (const key of keys) {
        const profile = profileFor(key)
        const urlTemplate = feedUrls[key]
        results.push(
          await runTimetableImportJob({
            db,
            logger,
            profile,
            urlTemplate,
            today: localDate(Date.now()),
            download: (url, filePath, conditions) =>
              safeDownloadToFile(url, filePath, {
                allowedHosts: [...profile.allowedHosts],
                connectTimeoutMs: config.HTTP_CONNECT_TIMEOUT_MS,
                totalTimeoutMs: config.TIMETABLE_DOWNLOAD_TIMEOUT_MS,
                maxBytes: config.TIMETABLE_MAX_DOWNLOAD_BYTES,
                conditions,
              }),
            minTripRatio: config.TIMETABLE_MIN_TRIP_RATIO,
            expiryWarningDays: config.TIMETABLE_EXPIRY_WARNING_DAYS,
            importRunRetentionDays: config.IMPORT_RUN_RETENTION_DAYS,
          }),
        )
      }
      return results
    })

    if (outcomes === 'locked') {
      logger.warn('timetable import already running, aborting now')
      return
    }

    // Every outcome but `error` may have relinked the stops of the active
    // version (also `skipped`/`stale`), so the timetable responses in the
    // monitor namespace are invalidated too.
    await bumpCacheNamespaces(config, logger, [
      'context',
      ...(outcomes.some((o) => o !== 'error') ? ['monitor'] : []),
    ])
    if (outcomes.some((o) => o === 'error')) {
      process.exitCode = 1
    }
  } finally {
    await closeDb(db)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runTimetableImport().catch((err: unknown) => {
    console.error(err)
    process.exitCode = 1
  })
}

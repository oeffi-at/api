// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { pathToFileURL } from 'node:url'

import { validateNewsFeed } from '../modules/disruptions/domain/feed-validator.js'
import { bumpCacheNamespaces } from '../platform/cache/job-cache.js'
import { loadConfig } from '../platform/config/env.js'
import { withAdvisoryLock } from '../platform/database/advisory-lock.js'
import { closeDb, createDb } from '../platform/database/db.js'
import { createLogger } from '../platform/logging/logger.js'
import { mapNewsFeed } from '../providers/wiener-linien/mapping.js'
import { WienerLinienDisruptionProvider } from '../providers/wiener-linien/wl-client.js'
import { runWienerLinienImportJob } from './run-wiener-linien-import.js'
import { WL_NEWS_LOCK_KEY } from './wiener-linien-lock-keys.js'

/**
 * `pnpm job:import:wiener-linien-news` — Wiener Linien newsList (news +
 * elevator outages, including media mirroring for "aktuelles" items)
 * import. Standalone CLI entrypoint invoked on a schedule. Also
 * imported by run-frequent-imports.ts (see import-wiener-linien.ts for why
 * `main` is exported under a unique, guarded name).
 */
export async function runWienerLinienNewsImport(): Promise<void> {
  const config = loadConfig()
  const logger = createLogger(config)
  const db = createDb(config, { max: 3 })

  try {
    const outcome = await withAdvisoryLock(db, WL_NEWS_LOCK_KEY, () =>
      runWienerLinienImportJob({
        db,
        logger,
        provider: new WienerLinienDisruptionProvider({
          disruptionsFeedUrl: config.WL_DISRUPTIONS_FEED_URL,
          newsFeedUrl: config.WL_NEWS_FEED_URL,
          connectTimeoutMs: config.HTTP_CONNECT_TIMEOUT_MS,
          totalTimeoutMs: config.HTTP_TOTAL_TIMEOUT_MS,
          maxBytes: config.HTTP_MAX_RESPONSE_BYTES,
        }),
        source: 'wl_news',
        providerId: 'wiener-linien',
        operatorSlug: 'wiener-linien',
        categoryScope: 'news',
        validate: validateNewsFeed,
        map: mapNewsFeed,
        importRunRetentionDays: config.IMPORT_RUN_RETENTION_DAYS,
        media: {
          config: {
            allowedHosts: config.MEDIA_ALLOWED_HOSTS,
            maxBytes: config.MEDIA_MAX_BYTES,
            connectTimeoutMs: config.HTTP_CONNECT_TIMEOUT_MS,
            totalTimeoutMs: config.MEDIA_TIMEOUT_MS,
          },
          urlPrefix: config.MEDIA_URL_PREFIX,
        },
        sanitizeMediaUrlPrefix: config.MEDIA_URL_PREFIX,
        deletionGuardMaxRatio: config.DELETION_GUARD_MAX_RATIO,
      }),
    )

    if (outcome === 'locked') {
      logger.warn('import of news data already running, aborting now')
      return
    }

    // Der API-Prozess ist ein anderer Prozess als dieser Cronjob — er
    // erfährt von neuen Daten nur, weil hier die Namensraum-Version steigt
    // (platform/cache/cache-key.ts). `context` immer, auch bei
    // stale/error: GET /v1/context zeigt den Quellenstatus, und der ändert
    // sich bei jedem Versuch (last_attempt_at). Ohne REDIS_URL ein No-Op.
    await bumpCacheNamespaces(config, logger, [
      'context',
      ...(outcome === 'success' ? ['disruptions', 'reference'] : []),
    ])
    if (outcome !== 'success') {
      process.exitCode = 1
    }
  } finally {
    await closeDb(db)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runWienerLinienNewsImport().catch((err: unknown) => {
    console.error(err)
    process.exitCode = 1
  })
}

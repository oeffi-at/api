// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { pathToFileURL } from 'node:url'

import { validateOebbFeed } from '../modules/disruptions/domain/feed-validator.js'
import { bumpCacheNamespaces } from '../platform/cache/job-cache.js'
import { loadConfig } from '../platform/config/env.js'
import { withAdvisoryLock } from '../platform/database/advisory-lock.js'
import { closeDb, createDb } from '../platform/database/db.js'
import { createLogger } from '../platform/logging/logger.js'
import { mapOebbFeed } from '../providers/oebb/mapping.js'
import { OebbDisruptionProvider } from '../providers/oebb/oebb-client.js'
import { OEBB_LOCK_KEY } from './oebb-lock-keys.js'
import { runWienerLinienImportJob } from './run-wiener-linien-import.js'

/**
 * `pnpm job:import:oebb` — ÖBB verkehrsmeldungen (baustelle/streckeninfo)
 * import. Standalone CLI entrypoint invoked on a schedule, mirroring
 * import-wiener-linien.ts's structure.
 *
 * Reuses runWienerLinienImportJob (jobs/run-wiener-linien-import.ts) as
 * its orchestration — despite the name, that function is already fully
 * provider-agnostic (provider/validate/map/providerId/operatorSlug are
 * all parameters; see its own module doc on being "deliberately pure
 * orchestration"). Not renamed here to keep this task's changes scoped
 * to the ÖBB adapter itself, per the project's scope
 * discipline (docs/PROJECT_GUIDE.md) — a rename is a reasonable follow-up, not a requirement of
 * this change.
 *
 * Also imported by run-frequent-imports.ts (see import-wiener-linien.ts
 * for why `main` is exported under a unique, guarded name).
 */
export async function runOebbImport(): Promise<void> {
  const config = loadConfig()
  const logger = createLogger(config)

  // Kill-Switch (OEBB_ENABLED, ADR-0026): Ist er aus, wird der Feed gar nicht
  // erst abgerufen. Kein DB-Connect, kein Advisory-Lock, kein HTTP-Request.
  if (!config.OEBB_ENABLED) {
    logger.info('OEBB_ENABLED is false — skipping ÖBB import')
    return
  }

  const db = createDb(config, { max: 3 })

  try {
    const outcome = await withAdvisoryLock(db, OEBB_LOCK_KEY, () =>
      runWienerLinienImportJob({
        db,
        logger,
        provider: new OebbDisruptionProvider({
          feedUrl: config.OEBB_FEED_URL,
          connectTimeoutMs: config.HTTP_CONNECT_TIMEOUT_MS,
          totalTimeoutMs: config.HTTP_TOTAL_TIMEOUT_MS,
          maxBytes: config.HTTP_MAX_RESPONSE_BYTES,
        }),
        source: 'oebb',
        providerId: 'oebb',
        operatorSlug: 'oebb',
        // No WL-style news/traffic split for ÖBB — one source, one scope.
        // NEWS_SCOPE_CATEGORY_IDS (-1/13296) never matches -2/-3, so
        // 'traffic' correctly includes both ÖBB categories (see
        // docs/adr/0009-oebb-category-and-state-mapping.md).
        categoryScope: 'traffic',
        validate: validateOebbFeed,
        map: mapOebbFeed,
        importRunRetentionDays: config.IMPORT_RUN_RETENTION_DAYS,
        // ÖBB's feed carries no images to mirror (unlike WL's newsList).
        sanitizeMediaUrlPrefix: config.MEDIA_URL_PREFIX,
        deletionGuardMaxRatio: config.DELETION_GUARD_MAX_RATIO,
      }),
    )

    if (outcome === 'locked') {
      logger.warn('import of ÖBB data already running, aborting now')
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
  runOebbImport().catch((err: unknown) => {
    console.error(err)
    process.exitCode = 1
  })
}

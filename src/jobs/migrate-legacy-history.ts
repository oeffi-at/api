// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { loadLegacyMysqlConfig } from '../modules/disruptions/legacy-migration/legacy-mysql-config.js'
import { LegacyMysqlSource } from '../modules/disruptions/legacy-migration/legacy-mysql-source.js'
import { runLegacyMigration } from '../modules/disruptions/legacy-migration/run-legacy-migration.js'
import { findOperatorBySlug } from '../modules/operators/operators-repository.js'
import {
  emptyCounters,
  finishImportRun,
  startImportRun,
} from '../modules/source-health/import-run.js'
import { recordSourceError, recordSourceSuccess } from '../modules/source-health/source-status.js'
import { loadConfig } from '../platform/config/env.js'
import { withAdvisoryLock } from '../platform/database/advisory-lock.js'
import { closeDb, createDb } from '../platform/database/db.js'
import { createLogger } from '../platform/logging/logger.js'
import { LEGACY_MIGRATION_LOCK_KEY } from './legacy-migration-lock-key.js'

/**
 * `pnpm job:migrate:legacy-history` — the one-time Phase 3 historical data
 * migration.
 * Standalone CLI entrypoint, run manually against a
 * legacy MySQL/MariaDB source — not part of any schedule.
 * Safely re-runnable: run-legacy-migration.ts resumes via the
 * external_references synthetic-key checkpoint, and Pass 2 (platform
 * archive) is fully idempotent.
 *
 * Progress is NOT visible via `GET /v1/disruptions` — migrated history
 * mostly ends up `status='deleted'` (it's history), while that endpoint
 * defaults to `status=active`. Watch the per-page progress log lines
 * (run-legacy-migration.ts) instead, or query `disruptions`/
 * `external_references` directly.
 */
const PROVIDER_ID = 'wiener-linien'
const OPERATOR_SLUG = 'wiener-linien'
const SOURCE = 'legacy_migration'

async function main(): Promise<void> {
  const config = loadConfig()
  const legacyConfig = loadLegacyMysqlConfig()
  const logger = createLogger(config)
  const db = createDb(config, { max: 3 })

  try {
    const outcome = await withAdvisoryLock(db, LEGACY_MIGRATION_LOCK_KEY, async () => {
      const operator = await findOperatorBySlug(db, OPERATOR_SLUG)
      if (!operator) {
        throw new Error(`Operator not seeded: ${OPERATOR_SLUG}`)
      }

      const importRunId = await startImportRun(db, {
        providerId: PROVIDER_ID,
        source: SOURCE,
        triggeredBy: 'cli',
      })

      const source = await LegacyMysqlSource.connect(legacyConfig)
      try {
        const summary = await runLegacyMigration({
          db,
          logger,
          source,
          providerId: PROVIDER_ID,
          operatorId: operator.id,
          mediaUrlPrefix: config.MEDIA_URL_PREFIX,
          disruptionBatchSize: legacyConfig.LEGACY_MIGRATION_DISRUPTION_BATCH_SIZE,
          platformChunkSize: legacyConfig.LEGACY_MIGRATION_PLATFORM_CHUNK_SIZE,
          importRunId,
        })

        const counters = emptyCounters()
        counters.recordsCreated = summary.groupsMigrated + summary.standaloneMigrated
        counters.recordsSkipped = summary.groupsSkipped + summary.standaloneSkipped
        await finishImportRun(db, importRunId, 'success', counters)
        await recordSourceSuccess(db, SOURCE, PROVIDER_ID)
        logger.info(summary, 'legacy history migration completed')
        return 'success' as const
      } catch (err) {
        const message = err instanceof Error ? err.message : 'unknown error'
        const counters = emptyCounters()
        counters.technicalErrors = 1
        await finishImportRun(db, importRunId, 'error', counters, message).catch(() => undefined)
        await recordSourceError(db, SOURCE, PROVIDER_ID, message).catch(() => undefined)
        throw err
      } finally {
        await source.close()
      }
    })

    if (outcome === 'locked') {
      logger.warn('legacy history migration already running, aborting now')
      return
    }
  } finally {
    await closeDb(db)
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

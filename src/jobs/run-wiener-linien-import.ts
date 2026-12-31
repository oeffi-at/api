// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'
import type { Logger } from 'pino'

import {
  upsertCategories,
  upsertCategoryGroups,
} from '../modules/disruptions/categories-repository.js'
import { isNewsDisplayCategory } from '../modules/disruptions/domain/category-scope.js'
import {
  importDisruptionsBatch,
  pruneOrphanedMedia,
} from '../modules/disruptions/disruptions-repository.js'
import type { CategoryScope, ImportEntry } from '../modules/disruptions/disruptions-repository.js'
import { mirrorExternalImages } from '../modules/disruptions/media-mirroring.js'
import type { MirroredMedia } from '../modules/disruptions/media-mirroring.js'
import { normalizeEntry } from '../modules/disruptions/normalizer.js'
import type { DisruptionProvider, RawFeedBatch } from '../modules/disruptions/provider.js'
import { listModes } from '../modules/lines/lines-repository.js'
import { findOperatorBySlug } from '../modules/operators/operators-repository.js'
import {
  emptyCounters,
  finishImportRun,
  pruneOldImportRuns,
  startImportRun,
} from '../modules/source-health/import-run.js'
import {
  recordSourceError,
  recordSourceStale,
  recordSourceSuccess,
} from '../modules/source-health/source-status.js'
import type { DB } from '../platform/database/types.js'
import type { MediaStoreConfig } from '../platform/media/media-store.js'

/**
 * Shared orchestration for both Wiener Linien import jobs (trafficInfoList
 * / newsList) — the full pipeline from the original rebuild plan's Phase 2:
 * "Provider-Client -> Validierung -> Normalisierung -> Deduplizierung ->
 * PostgreSQL", wrapped with ImportRun/SourceStatus bookkeeping
 * (modules/source-health). Deliberately pure orchestration — no fetching,
 * validation, mapping, normalization, or persistence logic lives here
 * itself (ADR-0002 point 4); it only sequences already-tested pieces from
 * their owning modules.
 *
 * A failed fetch, a structurally invalid feed, and a deletion-guard block
 * are all treated the same way: the source is marked 'stale', existing
 * data stays untouched, and the run still records itself (so silence in
 * ImportRun/SourceStatus is never mistaken for "nothing happened").
 */

export interface MediaMirrorOptions {
  config: MediaStoreConfig
  urlPrefix: string
  fetchImpl?: typeof fetch
}

export interface WienerLinienImportJobParams {
  db: Kysely<DB>
  logger: Logger
  provider: DisruptionProvider
  source: string
  providerId: string
  operatorSlug: string
  categoryScope: CategoryScope
  validate: (raw: unknown) => string[]
  map: (raw: unknown) => RawFeedBatch
  importRunRetentionDays: number
  /** Set only for the news job — enables per-entry media mirroring for category 13296 entries. */
  media?: MediaMirrorOptions
  /** Passed through to normalizeEntry's sanitizer — should already be the *final* media URL prefix used by any mirroring above. */
  sanitizeMediaUrlPrefix: string | null
  /** See ImportBatchParams.deletionGuardMaxRatio — undefined in normal operation. */
  deletionGuardMaxRatio?: number
}

export type ImportJobOutcome = 'success' | 'stale' | 'error' | 'locked'

/**
 * Retention (pruneOldImportRuns) is housekeeping, not the job's actual
 * outcome — a transient pruning failure must never turn an otherwise
 * successful/stale import into a reported 'error' (which the outer
 * try/catch would do if this were allowed to throw uncaught). Logged, not
 * silently dropped.
 */
async function pruneQuietly(db: Kysely<DB>, retentionDays: number, logger: Logger): Promise<void> {
  try {
    await pruneOldImportRuns(db, retentionDays)
  } catch (err) {
    logger.warn({ err }, 'import_runs retention cleanup failed (non-fatal)')
  }
}

/**
 * Same "housekeeping must never fail the job" treatment as pruneQuietly
 * above — orphaned media cleanup is a nice-to-have, not something a
 * transient error should be allowed to turn into a reported 'error' outcome.
 */
async function pruneMediaQuietly(db: Kysely<DB>, logger: Logger): Promise<void> {
  try {
    const result = await pruneOrphanedMedia(db)
    if (result.dbOrphansRemoved > 0) {
      logger.info(result, 'orphaned media cleanup')
    }
  } catch (err) {
    logger.warn({ err }, 'orphaned media cleanup failed (non-fatal)')
  }
}

async function finishAsStale(
  db: Kysely<DB>,
  importRunId: number,
  source: string,
  providerId: string,
  message: string,
  counters: ReturnType<typeof emptyCounters>,
  retentionDays: number,
  logger: Logger,
): Promise<'stale'> {
  await recordSourceStale(db, source, providerId, message)
  await finishImportRun(db, importRunId, 'stale', counters, message)
  await pruneQuietly(db, retentionDays, logger)
  return 'stale'
}

export async function runWienerLinienImportJob(
  params: WienerLinienImportJobParams,
): Promise<Exclude<ImportJobOutcome, 'locked'>> {
  const { db, logger, provider, source, providerId, operatorSlug, categoryScope } = params
  const importRunId = await startImportRun(db, { providerId, source, triggeredBy: 'cli' })
  const counters = emptyCounters()

  try {
    const operator = await findOperatorBySlug(db, operatorSlug)
    if (!operator) {
      throw new Error(`Operator not seeded: ${operatorSlug}`)
    }

    const raw = await provider.fetchRawFeed(source)
    if (raw === null) {
      const message = 'Feed konnte nicht geladen werden'
      logger.warn({ source }, message)
      return await finishAsStale(
        db,
        importRunId,
        source,
        providerId,
        message,
        counters,
        params.importRunRetentionDays,
        logger,
      )
    }

    const errors = params.validate(raw)
    counters.validationErrors = errors.length
    if (errors.length > 0) {
      const message = `Feed-Validierung fehlgeschlagen: ${errors.join('; ')}`
      logger.warn({ source, errors }, message)
      return await finishAsStale(
        db,
        importRunId,
        source,
        providerId,
        message,
        counters,
        params.importRunRetentionDays,
        logger,
      )
    }

    const batch = params.map(raw)
    counters.recordsRead = batch.entries.length

    await upsertCategoryGroups(db, batch.categoryGroups)
    await upsertCategories(db, batch.categories)

    const modes = await listModes(db)

    const importEntries: ImportEntry[] = []
    for (const rawEntry of batch.entries) {
      let descriptionHtml = rawEntry.descriptionHtml
      let media: MirroredMedia[] | undefined

      if (params.media && isNewsDisplayCategory(rawEntry.categoryId)) {
        const mirrored = await mirrorExternalImages(
          descriptionHtml,
          rawEntry.externalId,
          params.media.config,
          params.media.urlPrefix,
          params.media.fetchImpl,
        )
        descriptionHtml = mirrored.html
        media = mirrored.downloaded
        if (mirrored.failed.length > 0) {
          // Not an import error (see media-mirroring.ts's module doc) — but
          // silent forever is how the WL image host switch to Azure Blob
          // Storage went unnoticed until a reader reported a missing
          // "Skizze" (see MEDIA_ALLOWED_HOSTS's history in env.ts). A
          // disallowed host or a persistently failing one should show up in
          // logs/monitoring, not just as a dropped <img src>.
          logger.warn(
            { externalId: rawEntry.externalId, failed: mirrored.failed },
            'media mirroring failed for one or more images',
          )
        }
      }

      const normalized = normalizeEntry(
        { ...rawEntry, descriptionHtml },
        { providerId, operatorId: operator.id, mediaUrlPrefix: params.sanitizeMediaUrlPrefix },
      )
      importEntries.push({ normalized, media })
    }

    const result = await importDisruptionsBatch(db, {
      providerId,
      operatorId: operator.id,
      categoryScope,
      applyGrouping: batch.applyGrouping,
      entries: importEntries,
      modes,
      importRunId,
      deletionGuardMaxRatio: params.deletionGuardMaxRatio,
    })

    counters.recordsCreated = result.created
    counters.recordsChanged = result.changed
    counters.recordsUnchanged = result.unchanged
    counters.recordsSkipped = result.terminated

    if (result.deletionGuardBlocked) {
      const message = result.deletionGuardMessage ?? 'Deletion guard blocked mass termination'
      logger.warn(
        {
          source,
          message,
          deletionGuard: result.deletionGuard,
          terminated: result.terminated,
          expectedExpired: result.expectedExpired,
        },
        'deletion guard blocked mass termination',
      )
      return await finishAsStale(
        db,
        importRunId,
        source,
        providerId,
        message,
        counters,
        params.importRunRetentionDays,
        logger,
      )
    }

    await recordSourceSuccess(db, source, providerId)
    await finishImportRun(db, importRunId, 'success', counters)
    await pruneQuietly(db, params.importRunRetentionDays, logger)
    if (params.media) {
      await pruneMediaQuietly(db, logger)
    }
    logger.info({ source, ...result }, 'import completed')
    return 'success'
  } catch (err) {
    counters.technicalErrors += 1
    const message = err instanceof Error ? err.message : 'unknown error'
    logger.error({ err, source }, 'import failed')
    await recordSourceError(db, source, providerId, message).catch(() => undefined)
    await finishImportRun(db, importRunId, 'error', counters, message).catch(() => undefined)
    await pruneQuietly(db, params.importRunRetentionDays, logger)
    return 'error'
  }
}

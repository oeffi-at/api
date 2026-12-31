// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { isNewsDisplayCategory } from '../../../modules/disruptions/domain/category-scope.js'
import { validateNewsFeed } from '../../../modules/disruptions/domain/feed-validator.js'
import {
  backfillNewsMedia,
  type BackfillMediaCandidate,
} from '../../../modules/disruptions/disruptions-repository.js'
import { mirrorExternalImages } from '../../../modules/disruptions/media-mirroring.js'
import { normalizeEntry } from '../../../modules/disruptions/normalizer.js'
import { findOperatorBySlug } from '../../../modules/operators/operators-repository.js'
import { mapNewsFeed } from '../../../providers/wiener-linien/mapping.js'
import { WienerLinienDisruptionProvider } from '../../../providers/wiener-linien/wl-client.js'
import { loadConfig } from '../../config/env.js'
import { createLogger } from '../../logging/logger.js'
import { closeDb, createDb } from '../db.js'

/**
 * `pnpm db:backfill-news-media` — one-off repair for `disruptions` rows
 * whose `<img>` tags lost their `src` because Wiener Linien moved its
 * newsList "Skizze" graphics off `wienerlinien.at` to an Azure Blob
 * Storage host that predates this backend's MEDIA_ALLOWED_HOSTS (see
 * env.ts's history comment and ADR-0018). Every image download quietly
 * failed the host allowlist, so `platform/security/html-sanitizer.ts`
 * dropped the `src`, leaving `<img alt="" />` stored and served — nothing
 * an import re-run alone can silently fix without also creating a
 * text-identical `disruption_versions` "Update" entry and bumping
 * `last_changed_at` for every affected row, since content_hash covers
 * description_html (see modules/disruptions/disruptions-repository.ts's
 * backfillNewsMedia doc comment for why this stays a separate, narrower
 * write path instead of reusing the regular upsertDisruptionContent).
 *
 * Re-fetches the live newsList feed (the only place the original image
 * URLs still exist — they were discarded, not stored, when sanitization
 * dropped them), re-runs the same mirror-then-normalize pipeline the
 * regular news import job uses, and for each row that matches its stored
 * counterpart in everything BUT description_html, writes the repaired
 * description_html + content_hash and persists the newly mirrored media
 * rows. Anything that doesn't match cleanly (a genuine content change
 * happened since the last import) is left alone — the next regular
 * `job:import:wiener-linien-news` tick will pick it up correctly.
 *
 * Same dry-run-by-default / --force structure as
 * cli/reclassify-disruptions.ts (both are one-off maintenance jobs over
 * already-persisted rows, not something that runs on every import tick).
 */

/** Sentinel used to abort the dry-run transaction; never escapes main(). */
class DryRunRollback extends Error {
  constructor() {
    super('dry run rollback')
    this.name = 'DryRunRollback'
  }
}

async function main(): Promise<void> {
  const force = process.argv.includes('--force')
  const config = loadConfig()
  const logger = createLogger(config)
  const db = createDb(config, { max: 2 })

  try {
    const operator = await findOperatorBySlug(db, 'wiener-linien')
    if (!operator) {
      throw new Error('Operator not seeded: wiener-linien')
    }

    const provider = new WienerLinienDisruptionProvider({
      disruptionsFeedUrl: config.WL_DISRUPTIONS_FEED_URL,
      newsFeedUrl: config.WL_NEWS_FEED_URL,
      connectTimeoutMs: config.HTTP_CONNECT_TIMEOUT_MS,
      totalTimeoutMs: config.HTTP_TOTAL_TIMEOUT_MS,
      maxBytes: config.HTTP_MAX_RESPONSE_BYTES,
    })

    const raw = await provider.fetchRawFeed('wl_news')
    if (raw === null) {
      throw new Error('Wiener Linien newsList feed konnte nicht geladen werden')
    }
    const errors = validateNewsFeed(raw)
    if (errors.length > 0) {
      throw new Error(`Feed-Validierung fehlgeschlagen: ${errors.join('; ')}`)
    }

    const batch = mapNewsFeed(raw)
    const mediaConfig = {
      allowedHosts: config.MEDIA_ALLOWED_HOSTS,
      maxBytes: config.MEDIA_MAX_BYTES,
      connectTimeoutMs: config.HTTP_CONNECT_TIMEOUT_MS,
      totalTimeoutMs: config.MEDIA_TIMEOUT_MS,
    }

    const candidates: BackfillMediaCandidate[] = []
    for (const entry of batch.entries) {
      if (!isNewsDisplayCategory(entry.categoryId)) {
        // Mirrors run-wiener-linien-import.ts's own gate — media mirroring
        // only ever applies to news-display entries; nothing else has ever
        // had a src stripped, so nothing else needs re-checking here.
        continue
      }
      const mirrored = await mirrorExternalImages(
        entry.descriptionHtml,
        entry.externalId,
        mediaConfig,
        config.MEDIA_URL_PREFIX,
      )
      if (mirrored.failed.length > 0) {
        logger.warn(
          { externalId: entry.externalId, failed: mirrored.failed },
          'backfill-news-media: media mirroring failed for one or more images',
        )
      }
      const normalized = normalizeEntry(
        { ...entry, descriptionHtml: mirrored.html },
        {
          providerId: 'wiener-linien',
          operatorId: operator.id,
          mediaUrlPrefix: config.MEDIA_URL_PREFIX,
        },
      )
      candidates.push({ externalId: entry.externalId, normalized, media: mirrored.downloaded })
    }

    logger.info({ candidates: candidates.length, dryRun: !force }, 'backfill-news-media: starting')

    await db
      .transaction()
      .execute(async (trx) => {
        const result = await backfillNewsMedia(trx, 'wiener-linien', candidates)

        for (const row of result.rows) {
          if (row.outcome !== 'updated') continue
          logger.info(
            { externalId: row.externalId, publicId: row.publicId },
            'backfill-news-media: repaired',
          )
        }

        const countOf = (outcome: (typeof result.rows)[number]['outcome']): number =>
          result.rows.filter((row) => row.outcome === outcome).length
        logger.info(
          {
            updated: result.updated,
            noChange: countOf('no-change'),
            skippedContentMismatch: countOf('skipped-content-mismatch'),
            notFound: countOf('not-found'),
          },
          force ? 'backfill-news-media: applied' : 'backfill-news-media: would apply (dry run)',
        )

        if (!force) {
          // Same convention as reclassify-disruptions.ts: the dry run is an
          // aborted transaction, not a second read-only code path that
          // could drift from what --force actually does.
          throw new DryRunRollback()
        }
      })
      .catch((err: unknown) => {
        if (!(err instanceof DryRunRollback)) {
          throw err
        }
      })

    if (!force) {
      logger.info('backfill-news-media: dry run only — pass --force to apply')
    }
  } finally {
    await closeDb(db)
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

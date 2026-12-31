// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { consolidateDuplicateDisruptions } from '../../../modules/disruptions/disruptions-repository.js'
import { loadConfig } from '../../config/env.js'
import { createLogger } from '../../logging/logger.js'
import { closeDb, createDb } from '../db.js'

/**
 * `pnpm db:merge-duplicate-disruptions` — folds already-persisted duplicate
 * disruptions into one canonical row.
 *
 * Since the same consolidation now also runs at the end of every grouped
 * import (see disruptions-repository.ts's importDisruptionsBatch), this CLI
 * exists for the *backlog*: rows that were already split before that hook
 * shipped — most of them inherited from the 2026-08-29 legacy-history
 * migration, which faithfully ported legacy's own ungrouped `traffic_info`
 * rows (see legacy-migration/legacy-mysql-source.ts's
 * streamStandaloneRawRows). The import hook only fixes what it sees from
 * the next tick onwards; this cleans up what is already in the table.
 *
 * Both paths call the exact same function, so there is one clustering rule
 * rather than two — see domain/duplicate-consolidation.ts and
 * docs/adr/0015-duplicate-consolidation.md.
 *
 * Scoped to categoryScope 'traffic' only, matching the importer: news and
 * elevator entries are deliberately never grouped
 * (providers/wiener-linien/mapping.ts's mapNewsFeed), so merging them here
 * would contradict that decision rather than repair anything.
 *
 * Default is a dry run: reports what WOULD be merged, then rolls back.
 * Pass --force to commit.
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
    logger.info(
      { host: config.DB_HOST, database: config.DB_NAME, dryRun: !force },
      'merge-duplicate-disruptions: starting',
    )

    await db
      .transaction()
      .execute(async (trx) => {
        const result = await consolidateDuplicateDisruptions(trx, {
          providerId: 'wiener-linien',
          categoryScope: 'traffic',
        })

        if (result.blocked) {
          logger.warn(
            { message: result.message },
            'merge-duplicate-disruptions: guard blocked consolidation',
          )
        }
        for (const cluster of result.clusters) {
          logger.info(
            { canonical: cluster.canonicalPublicId, duplicates: cluster.duplicatePublicIds },
            'merge-duplicate-disruptions: cluster',
          )
        }
        logger.info(
          { merged: result.merged, clusters: result.clusters.length },
          force
            ? 'merge-duplicate-disruptions: applied'
            : 'merge-duplicate-disruptions: would merge (dry run)',
        )

        if (!force) {
          // The dry run is expressed as an aborted transaction rather than
          // a second, drift-prone read-only code path — this way it
          // exercises exactly the code --force would run.
          throw new DryRunRollback()
        }
      })
      .catch((err: unknown) => {
        if (!(err instanceof DryRunRollback)) {
          throw err
        }
      })

    if (!force) {
      logger.info('merge-duplicate-disruptions: dry run only — pass --force to apply')
    }
  } finally {
    await closeDb(db)
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

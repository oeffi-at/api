// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { CLASSIFIER_VERSION } from '../../../modules/disruptions/domain/kind-classifier.js'
import { reclassifyDisruptions } from '../../../modules/disruptions/disruptions-repository.js'
import { loadConfig } from '../../config/env.js'
import { createLogger } from '../../logging/logger.js'
import { closeDb, createDb } from '../db.js'

/**
 * `pnpm db:reclassify-disruptions` — re-runs classifyDisruptionKind /
 * classifyStopChange against already-persisted disruptions whose
 * classifier_version predates the current one.
 *
 * ADR-0003 described this job but deliberately deferred building it until
 * "the first rule change" actually happened. ADR-0016 is that rule change
 * (classifyStopChange's action pattern widened to also catch stop
 * *renamings*, not just closures/relocations — e.g. "D, 1, 2, 46, 49, 71,
 * …: Umbenennung einer Haltestelle", which was live in production, wrongly
 * classified as an acute disruption). CLASSIFIER_VERSION was bumped 2 → 3
 * alongside that fix, which is what puts every already-imported row in
 * scope for this run.
 *
 * Same structure as cli/merge-duplicate-disruptions.ts on purpose (both
 * are one-off maintenance jobs over already-persisted rows, not something
 * that runs on every import tick): default is a dry run, reports what
 * WOULD change, then rolls back; --force commits.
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
      { targetVersion: CLASSIFIER_VERSION, dryRun: !force },
      'reclassify-disruptions: starting',
    )

    await db
      .transaction()
      .execute(async (trx) => {
        const result = await reclassifyDisruptions(trx)

        for (const outcome of result.outcomes) {
          if (!outcome.changed) continue
          logger.info(
            {
              publicId: outcome.publicId,
              from: outcome.from,
              to: outcome.to,
            },
            'reclassify-disruptions: transition',
          )
        }

        logger.info(
          { examined: result.examined, changed: result.changed },
          force
            ? 'reclassify-disruptions: applied'
            : 'reclassify-disruptions: would apply (dry run)',
        )

        if (!force) {
          // Same convention as merge-duplicate-disruptions.ts: the dry run
          // is an aborted transaction, not a second read-only code path
          // that could drift from what --force actually does.
          throw new DryRunRollback()
        }
      })
      .catch((err: unknown) => {
        if (!(err instanceof DryRunRollback)) {
          throw err
        }
      })

    if (!force) {
      logger.info('reclassify-disruptions: dry run only — pass --force to apply')
    }
  } finally {
    await closeDb(db)
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

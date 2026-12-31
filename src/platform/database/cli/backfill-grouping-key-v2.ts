// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { backfillGroupingKeysV2 } from '../../../modules/disruptions/disruptions-repository.js'
import type { GroupingKeyBackfillResult } from '../../../modules/disruptions/disruptions-repository.js'
import { WL_NEWS_LOCK_KEY, WL_TRAFFIC_LOCK_KEY } from '../../../jobs/wiener-linien-lock-keys.js'
import { loadConfig } from '../../config/env.js'
import { createLogger } from '../../logging/logger.js'
import { withAdvisoryLock } from '../advisory-lock.js'
import { closeDb, createDb } from '../db.js'

/**
 * `pnpm db:backfill-grouping-key-v2` — one-off backfill for ADR-0037's
 * grouping-key format change. Active groups heal on their own (the import's
 * unchanged-content resync rewrites `disruptions.grouping_key`), but
 * historical and inactive rows never see another tick; without this run
 * they would keep a legacy key forever.
 *
 * Rewrites every Disruption's key from its own stored fields, and a member
 * reference's key only when that member provably carried the Disruption's
 * text (see backfillGroupingKeysV2). Remaining legacy member keys are
 * reported, never guessed.
 *
 * Same dry-run-by-default / --force / both-WL-advisory-locks structure as
 * the other one-off maintenance CLIs in this directory: it rewrites the
 * very column a running import tick compares against.
 */

class DryRunRollback extends Error {}

async function main(): Promise<void> {
  const force = process.argv.includes('--force')
  const config = loadConfig()
  const logger = createLogger(config)
  const db = createDb(config, { max: 1 })

  try {
    const outcome = await db.connection().execute((connection) =>
      withAdvisoryLock(connection, WL_TRAFFIC_LOCK_KEY, () =>
        withAdvisoryLock(connection, WL_NEWS_LOCK_KEY, async () => {
          let result: GroupingKeyBackfillResult | null = null
          await connection
            .transaction()
            .execute(async (trx) => {
              result = await backfillGroupingKeysV2(trx)
              if (!force) {
                throw new DryRunRollback()
              }
            })
            .catch((error: unknown) => {
              if (!(error instanceof DryRunRollback)) {
                throw error
              }
            })

          logger.info(
            { ...(result ?? {}), dryRun: !force },
            force
              ? 'backfill-grouping-key-v2: applied'
              : 'backfill-grouping-key-v2: would apply (dry run) — pass --force to apply',
          )
        }),
      ),
    )

    if (outcome === 'locked') {
      logger.warn(
        'backfill-grouping-key-v2: a Wiener Linien import is currently running — try again later',
      )
      process.exitCode = 1
    }
  } finally {
    await closeDb(db)
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

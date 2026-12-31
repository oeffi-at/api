// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { WL_NEWS_LOCK_KEY, WL_TRAFFIC_LOCK_KEY } from '../../../jobs/wiener-linien-lock-keys.js'
import { loadConfig } from '../../config/env.js'
import { createLogger } from '../../logging/logger.js'
import { withAdvisoryLock } from '../advisory-lock.js'
import { closeDb, createDb } from '../db.js'
import { buildConfirmedArgs, shouldPromptInteractively } from './interactive-cli.js'

class DryRunRollback extends Error {}

function readPublicId(argv: string[]): string {
  const index = argv.indexOf('--only')
  const value = index === -1 ? undefined : argv[index + 1]
  if (!value || value.startsWith('--')) {
    throw new Error('reset-disruption-history requires --only <publicId>')
  }
  return value
}

async function main(): Promise<void> {
  const suppliedArgv = process.argv.slice(2)
  const argv = shouldPromptInteractively(suppliedArgv)
    ? await buildConfirmedArgs(async (prompt) => {
        const publicId = await prompt.ask('Public-ID der Störung: ')
        const apply = (
          await prompt.ask('Historie wirklich löschen statt nur Dry-Run? (j/N): ')
        ).toLowerCase()
        return ['--only', publicId, ...(apply === 'j' ? ['--force'] : [])]
      })
    : suppliedArgv
  const publicId = readPublicId(argv)
  const force = argv.includes('--force')
  const config = loadConfig()
  const logger = createLogger(config)
  const db = createDb(config, { max: 1 })

  try {
    const outcome = await db.connection().execute((connection) =>
      withAdvisoryLock(connection, WL_TRAFFIC_LOCK_KEY, () =>
        withAdvisoryLock(connection, WL_NEWS_LOCK_KEY, async () => {
          let removed = 0
          await connection
            .transaction()
            .execute(async (trx) => {
              const disruption = await trx
                .selectFrom('disruptions')
                .select(['id', 'public_id'])
                .where('public_id', '=', publicId)
                .executeTakeFirst()
              if (!disruption) {
                throw new Error(`No disruption found with public_id "${publicId}"`)
              }

              const result = await trx
                .deleteFrom('disruption_versions')
                .where('disruption_id', '=', disruption.id)
                .where('version_no', '>', 1)
                .executeTakeFirst()
              removed = Number(result.numDeletedRows)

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
            { publicId, removedVersions: removed, dryRun: !force },
            force
              ? 'reset-disruption-history: corrupted update history removed'
              : 'reset-disruption-history: would remove corrupted update history (dry run)',
          )
        }),
      ),
    )

    if (outcome === 'locked') {
      logger.warn(
        'reset-disruption-history: a Wiener Linien import is currently running — try again later',
      )
      process.exitCode = 1
    }
  } finally {
    await closeDb(db)
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})

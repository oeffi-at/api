// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { FileMigrationProvider, Migrator } from 'kysely/migration'

import { loadConfig } from '../../config/env.js'
import { createLogger } from '../../logging/logger.js'
import { closeDb, createDb } from '../db.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const migrationFolder = path.join(__dirname, '..', 'migrations')

/**
 * Standalone CLI entrypoint — invoked locally via `pnpm migrate`, and as
 * `node dist/platform/database/cli/migrate.js` after a build (the API does
 * not migrate on start, see docs/DEPLOYMENT.md). Uses its own
 * short-lived pool rather than the app's long-running one.
 */
async function main(): Promise<void> {
  const config = loadConfig()
  const logger = createLogger(config)
  const db = createDb(config, { max: 2 })

  const migrator = new Migrator({
    db,
    provider: new FileMigrationProvider({ fs, path, migrationFolder }),
  })

  try {
    const { error, results } = await migrator.migrateToLatest()

    for (const result of results ?? []) {
      if (result.status === 'Success') {
        logger.info({ migration: result.migrationName }, 'migration applied')
      } else if (result.status === 'Error') {
        logger.error({ migration: result.migrationName }, 'migration failed')
      }
    }

    if (error) {
      logger.error({ err: error }, 'migration run failed')
      process.exitCode = 1
    } else if (!results || results.length === 0) {
      logger.info('no pending migrations')
    }
  } finally {
    await closeDb(db)
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import path from 'node:path'

import { Kysely, PostgresDialect } from 'kysely'
import { Pool } from 'pg'
import type { PoolConfig } from 'pg'

import type { Config } from '../config/env.js'
import type { DB } from './types.js'

/**
 * Creates a Kysely instance backed by its own pg Pool. Callers own the
 * returned instance's lifecycle and must call closeDb() on it.
 *
 * Pool is kept small (see poolOverrides.max / Config.DB_POOL_MAX): a single
 * long-running Node process, not a fleet of
 * horizontally-scaled instances multiplying connection counts.
 *
 * Every connection carries `application_name` `oeffi-api:<script>` (e.g.
 * `oeffi-api:server`, `oeffi-api:run-frequent-imports`), so
 * `pg_stat_activity` shows which process holds which connection when the
 * instance runs out of slots (issue #52).
 */
export function createDb(config: Config, poolOverrides: Partial<PoolConfig> = {}): Kysely<DB> {
  const pool = new Pool({
    host: config.DB_HOST,
    port: config.DB_PORT,
    database: config.DB_NAME,
    user: config.DB_USER,
    password: config.DB_PASSWORD,
    ssl: config.DB_SSL ? { rejectUnauthorized: false } : undefined,
    max: config.DB_POOL_MAX,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    application_name: defaultApplicationName(),
    ...poolOverrides,
  })

  return new Kysely<DB>({
    dialect: new PostgresDialect({ pool }),
  })
}

export async function closeDb(db: Kysely<DB>): Promise<void> {
  await db.destroy()
}

function defaultApplicationName(): string {
  const script = process.argv[1]
  const name = script ? path.basename(script, path.extname(script)) : 'unknown'
  return `oeffi-api:${name}`
}

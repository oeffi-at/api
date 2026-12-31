// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { FileMigrationProvider, Migrator } from 'kysely/migration'
import pino from 'pino'
import { beforeAll, describe, expect, it } from 'vitest'

import { createApp } from '../../src/app/app.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import { loadTestConfig } from './helpers/test-config.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const migrationFolder = path.join(
  __dirname,
  '..',
  '..',
  'src',
  'platform',
  'database',
  'migrations',
)
const logger = pino({ level: 'silent' })

describe('GET /v1/health', () => {
  const config = loadTestConfig()

  beforeAll(async () => {
    const db = createDb(config, { max: 2 })
    const migrator = new Migrator({
      db,
      provider: new FileMigrationProvider({ fs, path, migrationFolder }),
    })
    await migrator.migrateToLatest()
    await closeDb(db)
  })

  it('returns 200 {status:"ok"} when the database is reachable', async () => {
    const db = createDb(config)
    const app = createApp({ db, logger })

    try {
      const res = await app.request('/v1/health')
      expect(res.status).toBe(200)

      const body = (await res.json()) as { status: string; time: string; version: string }
      expect(body).toMatchObject({ status: 'ok' })
      expect(typeof body.time).toBe('string')
      expect(typeof body.version).toBe('string')
    } finally {
      await closeDb(db)
    }
  })

  it('returns 503 {status:"down"} when the database is unreachable', async () => {
    // A closed-then-queried pool does not reliably reproduce "unreachable"
    // here: Kysely's Postgres driver initializes its underlying pg Pool
    // lazily on first query, so destroying a Kysely instance that never ran
    // a query is a no-op (the real pool is never ended). Pointing at a port
    // nothing listens on is both more realistic (mirrors an actual outage)
    // and deterministic.
    const db = createDb({ ...config, DB_PORT: 1 }, { connectionTimeoutMillis: 500 })
    const app = createApp({ db, logger })

    try {
      const res = await app.request('/v1/health')
      expect(res.status).toBe(503)

      const body = await res.json()
      expect(body).toMatchObject({ status: 'down' })
    } finally {
      await closeDb(db)
    }
  })
})

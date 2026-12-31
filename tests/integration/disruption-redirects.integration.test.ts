// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { sql } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import pino from 'pino'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../../src/app/app.js'
import {
  findCurrentSlugByLegacyId,
  insertDisruptionRedirect,
} from '../../src/modules/disruptions/redirects-repository.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { loadTestConfig } from './helpers/test-config.js'
import type { Kysely } from 'kysely'

/**
 * ADR-0007's redirect mechanism (Phase 3): a migrated legacy numeric id
 * resolves to the disruption's current slug via 301, instead of 404ing.
 * The mechanism is tested here against a manually-inserted disruption row
 * (not the WL import pipeline) — deliberately decoupled from any
 * provider, since redirects are a general disruptions-API concern.
 */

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

const config = loadTestConfig()
let db: Kysely<DB>

async function insertTestDisruption(publicId: string): Promise<number> {
  const row = await db
    .insertInto('disruptions')
    .values({
      public_id: publicId,
      provider_id: 'wiener-linien',
      operator_id: (
        await db
          .selectFrom('operators')
          .select('id')
          .where('slug', '=', 'wiener-linien')
          .executeTakeFirstOrThrow()
      ).id,
      category_id: -1,
      kind: 'elevator',
      classifier_version: 1,
      is_news: false,
      is_stop_change: false,
      title: 'Test',
      description: 'Test',
      description_html: '',
      content_hash: 'x',
      grouping_key: 'x',
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

beforeAll(async () => {
  db = createDb(config, { max: 3 })
  const migrator = new Migrator({
    db,
    provider: new FileMigrationProvider({ fs, path, migrationFolder }),
  })
  const { error } = await migrator.migrateToLatest()
  if (error) {
    throw error
  }
})

afterAll(async () => {
  await closeDb(db)
})

beforeEach(async () => {
  await sql`TRUNCATE TABLE disruption_redirects, external_references, disruptions RESTART IDENTITY CASCADE`.execute(
    db,
  )
})

describe('disruption redirects — repository', () => {
  it('returns null for an unknown legacy id', async () => {
    expect(await findCurrentSlugByLegacyId(db, '99999')).toBeNull()
  })

  it('resolves a legacy id to the current slug of the disruption it points at', async () => {
    const disruptionId = await insertTestDisruption('u1-aufzug-2026-08')
    await insertDisruptionRedirect(db, '12345', disruptionId)

    expect(await findCurrentSlugByLegacyId(db, '12345')).toBe('u1-aufzug-2026-08')
  })

  it('is idempotent: inserting the same legacy id twice updates rather than duplicates', async () => {
    const firstId = await insertTestDisruption('first-slug')
    const secondId = await insertTestDisruption('second-slug')

    await insertDisruptionRedirect(db, '12345', firstId)
    await insertDisruptionRedirect(db, '12345', secondId)

    expect(await findCurrentSlugByLegacyId(db, '12345')).toBe('second-slug')
    const count = await db
      .selectFrom('disruption_redirects')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .executeTakeFirst()
    expect(Number(count?.count)).toBe(1)
  })
})

describe('GET /v1/disruptions/{id} — redirect behavior', () => {
  it('404s for an id that is neither a current slug nor a known legacy id', async () => {
    const app = createApp({ db, logger })
    const res = await app.request('/v1/disruptions/does-not-exist')
    expect(res.status).toBe(404)
  })

  it('301-redirects a known legacy id to the current slug', async () => {
    const disruptionId = await insertTestDisruption('u1-aufzug-2026-08')
    await insertDisruptionRedirect(db, '12345', disruptionId)

    const app = createApp({ db, logger })
    const res = await app.request('/v1/disruptions/12345', { redirect: 'manual' })

    expect(res.status).toBe(301)
    expect(res.headers.get('location')).toBe('/v1/disruptions/u1-aufzug-2026-08')
  })

  it('still resolves the current slug directly (not just via redirect)', async () => {
    await insertTestDisruption('u1-aufzug-2026-08')

    const app = createApp({ db, logger })
    const res = await app.request('/v1/disruptions/u1-aufzug-2026-08')

    expect(res.status).toBe(200)
  })
})

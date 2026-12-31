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
  DEDUP_WINDOW_MS,
  hashClientIp,
  recordConfirmation,
} from '../../src/modules/disruptions/confirmations-repository.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { loadTestConfig } from './helpers/test-config.js'
import type { Kysely } from 'kysely'

/**
 * ADR-0012 (Phase 5, module 4): a purely display-only "N people confirmed
 * this" counter, additive to (not replacing) the frontend's existing
 * external Wiener-Linien confirmation link. Covers both the repository
 * (dedup window, count increment) and the route (rate limiting, 404/409).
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

async function insertTestDisruption(
  publicId: string,
  status: 'active' | 'deleted' = 'active',
): Promise<number> {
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
      status,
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
  await sql`TRUNCATE TABLE disruption_confirmations, external_references, disruptions RESTART IDENTITY CASCADE`.execute(
    db,
  )
})

describe('recordConfirmation', () => {
  it('increments confirmation_count on the first confirmation from a client', async () => {
    const id = await insertTestDisruption('u1-aufzug-2026-08')

    const result = await recordConfirmation(db, id, '203.0.113.1')

    expect(result).toEqual({ alreadyConfirmed: false, confirmationCount: 1 })
  })

  it('does not increment again for the same client within the dedup window', async () => {
    const id = await insertTestDisruption('u1-aufzug-2026-08')

    await recordConfirmation(db, id, '203.0.113.1')
    const second = await recordConfirmation(db, id, '203.0.113.1')

    expect(second).toEqual({ alreadyConfirmed: true, confirmationCount: 1 })
  })

  it('increments independently for different clients', async () => {
    const id = await insertTestDisruption('u1-aufzug-2026-08')

    await recordConfirmation(db, id, '203.0.113.1')
    const second = await recordConfirmation(db, id, '203.0.113.2')

    expect(second).toEqual({ alreadyConfirmed: false, confirmationCount: 2 })
  })

  it('allows the same client to confirm again once the dedup window has passed', async () => {
    const id = await insertTestDisruption('u1-aufzug-2026-08')
    await recordConfirmation(db, id, '203.0.113.1')

    // Backdate the dedup row past the window instead of waiting for real time to pass.
    await db
      .updateTable('disruption_confirmations')
      .set({ confirmed_at: new Date(Date.now() - DEDUP_WINDOW_MS - 1000) })
      .where('disruption_id', '=', id)
      .where('client_hash', '=', hashClientIp('203.0.113.1'))
      .execute()

    const second = await recordConfirmation(db, id, '203.0.113.1')

    expect(second).toEqual({ alreadyConfirmed: false, confirmationCount: 2 })
  })

  it('deletes every row past its dedup window on the next confirmation', async () => {
    const first = await insertTestDisruption('u1-aufzug-2026-08')
    const other = await insertTestDisruption('u2-aufzug-2026-08')
    await recordConfirmation(db, first, '203.0.113.1')
    await db
      .updateTable('disruption_confirmations')
      .set({ confirmed_at: new Date(Date.now() - DEDUP_WINDOW_MS - 1000) })
      .execute()

    await recordConfirmation(db, other, '203.0.113.2')

    const rows = await db.selectFrom('disruption_confirmations').select('disruption_id').execute()
    expect(rows.map((row) => row.disruption_id)).toEqual([other])
  })

  it('returns null for a disruption id that does not exist', async () => {
    expect(await recordConfirmation(db, 999_999, '203.0.113.1')).toBeNull()
  })

  it('never stores the raw IP', async () => {
    const id = await insertTestDisruption('u1-aufzug-2026-08')
    await recordConfirmation(db, id, '203.0.113.1')

    const row = await db
      .selectFrom('disruption_confirmations')
      .select('client_hash')
      .where('disruption_id', '=', id)
      .executeTakeFirstOrThrow()

    expect(row.client_hash).not.toContain('203.0.113.1')
  })
})

describe('POST /v1/disruptions/{id}/confirmations', () => {
  it('returns the incremented count and confirmation_count on the disruption itself', async () => {
    await insertTestDisruption('u1-aufzug-2026-08')
    const app = createApp({ db, logger })

    const res = await app.request('/v1/disruptions/u1-aufzug-2026-08/confirmations', {
      method: 'POST',
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      data: { confirmation_count: number; already_confirmed: boolean }
    }
    expect(body.data).toEqual({ confirmation_count: 1, already_confirmed: false })

    const getRes = await app.request('/v1/disruptions/u1-aufzug-2026-08')
    const getBody = (await getRes.json()) as { data: { confirmation_count: number } }
    expect(getBody.data.confirmation_count).toBe(1)
  })

  it('404s for an unknown disruption', async () => {
    const app = createApp({ db, logger })
    const res = await app.request('/v1/disruptions/does-not-exist/confirmations', {
      method: 'POST',
    })
    expect(res.status).toBe(404)
  })

  it('409s for a disruption that is no longer active', async () => {
    await insertTestDisruption('u1-aufzug-2026-08', 'deleted')
    const app = createApp({ db, logger })

    const res = await app.request('/v1/disruptions/u1-aufzug-2026-08/confirmations', {
      method: 'POST',
    })
    expect(res.status).toBe(409)
  })

  it('429s once a single client exceeds the per-window rate limit', async () => {
    const ids = await Promise.all(
      Array.from({ length: 11 }, (_, i) => insertTestDisruption(`disruption-${i}`)),
    )
    const app = createApp({ db, logger })

    const statuses: number[] = []
    const retryAfters: (string | null)[] = []
    for (const id of ids) {
      const res = await app.request(`/v1/disruptions/disruption-${ids.indexOf(id)}/confirmations`, {
        method: 'POST',
      })
      statuses.push(res.status)
      if (res.status === 429) retryAfters.push(res.headers.get('Retry-After'))
    }

    expect(statuses.filter((s) => s === 200)).toHaveLength(10)
    expect(statuses.filter((s) => s === 429)).toHaveLength(1)
    const retryAfter = Number(retryAfters[0])
    expect(retryAfter).toBeGreaterThanOrEqual(1)
    expect(retryAfter).toBeLessThanOrEqual(60)
  })
})

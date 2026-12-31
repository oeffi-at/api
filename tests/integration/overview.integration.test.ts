// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { sql } from 'kysely'
import type { Kysely } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import pino from 'pino'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../../src/app/app.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { loadTestConfig } from './helpers/test-config.js'

/**
 * GET /v1/overview (ADR-0051): alles für die Startseite in einer Antwort,
 * mit ETag/304. Die Meldungen müssen genau die aktive Liste sein, Feld für
 * Feld gleich der vollen Form.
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
const config = loadTestConfig()
let db: Kysely<DB>

const app = () => createApp({ db, logger: pino({ level: 'silent' }) })

async function insertDisruption(publicId: string, status: 'active' | 'deleted' = 'active') {
  const operator = await db
    .selectFrom('operators')
    .select('id')
    .where('slug', '=', 'wiener-linien')
    .executeTakeFirstOrThrow()
  await db
    .insertInto('disruptions')
    .values({
      public_id: publicId,
      provider_id: 'wiener-linien',
      operator_id: operator.id,
      category_id: -1,
      kind: 'disruption',
      classifier_version: 1,
      is_news: false,
      is_stop_change: false,
      status,
      deleted_at: status === 'deleted' ? new Date() : null,
      title: `U6: ${publicId}`,
      description: `Text ${publicId}`,
      description_html: `<p>Text <b>${publicId}</b></p>`,
      start_time: new Date(),
      content_hash: publicId,
      grouping_key: publicId,
      provider_meta: JSON.stringify({}),
    })
    .execute()
}

function expectSubset(summary: unknown, full: unknown, at: string): void {
  if (summary === null || typeof summary !== 'object') {
    expect(summary, at).toEqual(full)
    return
  }
  for (const [key, value] of Object.entries(summary)) {
    expect(full as object, `${at}.${key}`).toHaveProperty([key])
    expectSubset(value, (full as Record<string, unknown>)[key], `${at}.${key}`)
  }
}

beforeAll(async () => {
  db = createDb(config, { max: 3 })
  const migrator = new Migrator({
    db,
    provider: new FileMigrationProvider({ fs, path, migrationFolder }),
  })
  const { error } = await migrator.migrateToLatest()
  if (error) throw error
})

afterAll(async () => {
  await closeDb(db)
})

beforeEach(async () => {
  await sql`TRUNCATE TABLE disruption_member_state, external_references, disruption_impacts, disruptions RESTART IDENTITY CASCADE`.execute(
    db,
  )
})

interface OverviewBody {
  data: {
    disruptions: Array<Record<string, unknown> & { id: string }>
    truncated: boolean
    lines: unknown[]
    context: { revision: string; server_time: string; api_version: string }
    editorial_notices: unknown[]
  }
}

describe('GET /v1/overview', () => {
  it('liefert genau die aktiven Meldungen als Teilmenge der vollen Form, dazu Linien, Kontext und Hinweise', async () => {
    await insertDisruption('overview-a')
    await insertDisruption('overview-b')
    await insertDisruption('overview-weg', 'deleted')

    const res = await app().request('/v1/overview')
    expect(res.status).toBe(200)
    expect(res.headers.get('etag')).toMatch(/^W\/"/)
    const body = (await res.json()) as OverviewBody

    const list = (await (
      await app().request('/v1/disruptions?status=active&per_page=100')
    ).json()) as {
      data: Array<Record<string, unknown> & { id: string }>
    }
    expect(body.data.disruptions.map((d) => d.id)).toEqual(list.data.map((d) => d.id))
    expect(body.data.disruptions.map((d) => d.id).sort()).toEqual(['overview-a', 'overview-b'])
    body.data.disruptions.forEach((summary, i) => expectSubset(summary, list.data[i], summary.id))
    expect(body.data.disruptions[0]).not.toHaveProperty('description_html')
    expect(body.data.truncated).toBe(false)
    expect(Array.isArray(body.data.lines)).toBe(true)
    expect(body.data.context.revision).toBeTypeOf('string')
    expect(body.data.context.api_version).toBeTypeOf('string')
    expect(body.data.editorial_notices).toEqual([])
  })

  it('antwortet bei gleichem Stand mit 304 ohne Body und nach einer Änderung mit neuem ETag', async () => {
    await insertDisruption('overview-a')
    const first = await app().request('/v1/overview')
    const etag = first.headers.get('etag')!

    const unchanged = await app().request('/v1/overview', { headers: { 'If-None-Match': etag } })
    expect(unchanged.status).toBe(304)
    expect(await unchanged.text()).toBe('')
    expect(unchanged.headers.get('etag')).toBe(etag)

    await insertDisruption('overview-neu')
    const changed = await app().request('/v1/overview', { headers: { 'If-None-Match': etag } })
    expect(changed.status).toBe(200)
    expect(changed.headers.get('etag')).not.toBe(etag)
    const body = (await changed.json()) as OverviewBody
    expect(body.data.disruptions.map((d) => d.id)).toContain('overview-neu')
  })

  it.each(['/v1/disruptions?status=active&per_page=100', '/v1/lines'])(
    'GET %s antwortet bei gleichem Inhalt mit 304, nach einer Änderung neu (Task 5)',
    async (path) => {
      await insertDisruption('etag-a')
      const first = await app().request(path)
      expect(first.status).toBe(200)
      const etag = first.headers.get('etag')!
      expect(etag).toMatch(/^W\//)
      expect(first.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate')

      const again = await app().request(path, { headers: { 'If-None-Match': etag } })
      expect(again.status).toBe(304)
      expect(await again.text()).toBe('')

      if (path.startsWith('/v1/disruptions')) {
        await insertDisruption('etag-b')
        const changed = await app().request(path, { headers: { 'If-None-Match': etag } })
        expect(changed.status).toBe(200)
        expect(changed.headers.get('etag')).not.toBe(etag)
      }
    },
  )
})

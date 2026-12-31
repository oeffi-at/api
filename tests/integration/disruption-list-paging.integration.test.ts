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
 * GET /v1/disruptions selects the ids of a page first and loads the full
 * rows for those ids in a second step (disruptions-read-repository.ts
 * #listDisruptions). This pins what that split must not change: the sort
 * order across page borders, `total_items`, and the lifecycle fields of rows
 * beyond the first page.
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

const HOUR = 60 * 60 * 1000
const now = Date.now()

interface ListBody {
  data: Array<{ id: string; last_seen_at: string | null; effective_end_time: string | null }>
  meta: { pagination: { total_items: number; total_pages: number } }
}

async function list(query: string): Promise<ListBody> {
  const res = await createApp({ db, logger: pino({ level: 'silent' }) }).request(
    `/v1/disruptions?${query}`,
  )
  expect(res.status).toBe(200)
  return (await res.json()) as ListBody
}

async function insertDisruption(options: {
  publicId: string
  startTime: Date | null
  kind?: 'disruption' | 'construction' | 'elevator'
  status?: 'active' | 'deleted'
  /** Creates one external reference with member state carrying these values. */
  member?: { lastSeenAt: Date; endTime: Date }
}): Promise<void> {
  const operator = await db
    .selectFrom('operators')
    .select('id')
    .where('slug', '=', 'wiener-linien')
    .executeTakeFirstOrThrow()
  const disruption = await db
    .insertInto('disruptions')
    .values({
      public_id: options.publicId,
      provider_id: 'wiener-linien',
      operator_id: operator.id,
      category_id: -1,
      kind: options.kind ?? 'disruption',
      classifier_version: 1,
      is_news: false,
      is_stop_change: false,
      status: options.status ?? 'active',
      deleted_at: options.status === 'deleted' ? new Date(now) : null,
      title: options.publicId,
      description: '',
      description_html: '',
      start_time: options.startTime,
      content_hash: options.publicId,
      grouping_key: options.publicId,
      provider_meta: JSON.stringify({}),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  if (options.member) {
    const reference = await db
      .insertInto('external_references')
      .values({
        entity_type: 'disruption',
        entity_id: disruption.id,
        provider_id: 'wiener-linien',
        external_id: options.publicId,
        last_seen_at: options.member.lastSeenAt,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await db
      .insertInto('disruption_member_state')
      .values({
        external_reference_id: reference.id,
        end_time: options.member.endTime,
        is_present: true,
      })
      .execute()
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

describe('GET /v1/disruptions paging', () => {
  // Expected order: started (newest first, id as tie-breaker), future
  // start, unknown start, elevators last.
  const EXPECTED = [
    'started-new',
    'started-tie-b',
    'started-tie-a',
    'started-old-deleted',
    'future',
    'no-start',
    'elevator',
  ]
  const memberSeen = new Date(now - 2 * HOUR)
  const memberEnd = new Date(now + 5 * HOUR)

  beforeEach(async () => {
    const tie = new Date(now - 3 * HOUR)
    await insertDisruption({
      publicId: 'elevator',
      startTime: new Date(now - HOUR),
      kind: 'elevator',
    })
    await insertDisruption({ publicId: 'future', startTime: new Date(now + 24 * HOUR) })
    await insertDisruption({ publicId: 'no-start', startTime: null })
    await insertDisruption({
      publicId: 'started-old-deleted',
      startTime: new Date(now - 48 * HOUR),
      status: 'deleted',
      member: { lastSeenAt: memberSeen, endTime: memberEnd },
    })
    await insertDisruption({ publicId: 'started-tie-a', startTime: tie })
    await insertDisruption({ publicId: 'started-tie-b', startTime: tie })
    await insertDisruption({ publicId: 'started-new', startTime: new Date(now - HOUR) })
  })

  it('keeps the sort order across page borders and counts the whole set', async () => {
    const ids: string[] = []
    for (let page = 1; page <= 4; page++) {
      const body = await list(`status=all&per_page=2&page=${page}`)
      expect(body.meta.pagination.total_items).toBe(7)
      expect(body.meta.pagination.total_pages).toBe(4)
      ids.push(...body.data.map((item) => item.id))
    }
    expect(ids).toEqual(EXPECTED)

    const single = await list('status=all&per_page=100')
    expect(single.data.map((item) => item.id)).toEqual(EXPECTED)
  })

  it('returns the lifecycle fields for a row beyond the first page', async () => {
    const body = await list('status=all&per_page=2&page=2')
    const row = body.data.find((item) => item.id === 'started-old-deleted')
    expect(row?.last_seen_at).toBe(memberSeen.toISOString())
    expect(row?.effective_end_time).toBe(memberEnd.toISOString())
  })

  it('answers a page past the end with an empty list and the full count', async () => {
    const body = await list('status=all&per_page=2&page=9')
    expect(body.data).toEqual([])
    expect(body.meta.pagination.total_items).toBe(7)
  })

  it('applies the default status filter to count and page alike', async () => {
    const body = await list('per_page=3')
    expect(body.meta.pagination.total_items).toBe(6)
    expect(body.data.map((item) => item.id)).toEqual([
      'started-new',
      'started-tie-b',
      'started-tie-a',
    ])
  })

  it('pages the same way with a lifecycle filter', async () => {
    // Deleted → ended; everything else here is active or planned.
    const current = await list('status=all&lifecycle=current&per_page=4&page=2')
    expect(current.meta.pagination.total_items).toBe(6)
    expect(current.data.map((item) => item.id)).toEqual(['no-start', 'elevator'])
  })

  it('splits every row into exactly one lifecycle state, whatever the status filter', async () => {
    // Seven rows: one deleted (ended), one with a future start (planned), five active.
    const ids = async (query: string) => {
      const body = await list(`${query}&per_page=100`)
      expect(body.meta.pagination.total_items).toBe(body.data.length)
      return body.data.map((item) => item.id).sort()
    }

    const all = await ids('status=all')
    const active = await ids('status=all&lifecycle=active')
    const planned = await ids('status=all&lifecycle=planned')
    const ended = await ids('status=all&lifecycle=ended')

    expect(planned).toEqual(['future'])
    expect(ended).toEqual(['started-old-deleted'])
    expect([...active, ...planned, ...ended].sort()).toEqual(all)
    expect(new Set([...active, ...planned, ...ended]).size).toBe(all.length)

    // Combinations are the union, `current` is active + planned.
    expect(await ids('status=all&lifecycle=active,planned')).toEqual([...active, ...planned].sort())
    expect(await ids('status=all&lifecycle=current')).toEqual([...active, ...planned].sort())
    expect(await ids('status=all&lifecycle=planned,ended')).toEqual([...planned, ...ended].sort())
    expect(await ids('status=all&lifecycle=active,planned,ended')).toEqual(all)

    // The status filter narrows the same sets, it never changes a state.
    expect(await ids('status=active&lifecycle=ended')).toEqual([])
    expect(await ids('status=active&lifecycle=current')).toEqual([...active, ...planned].sort())
    expect(await ids('status=deleted&lifecycle=ended')).toEqual(ended)
    expect(await ids('status=deleted&lifecycle=current')).toEqual([])
  })

  it('counts a row the database still holds as active as ended once its end has passed', async () => {
    await insertDisruption({
      publicId: 'over-but-active',
      startTime: new Date(now - 6 * HOUR),
      member: { lastSeenAt: new Date(now - 3 * HOUR), endTime: new Date(now - 2 * HOUR) },
    })

    const ended = await list('status=all&lifecycle=ended&per_page=100')
    expect(ended.data.map((item) => item.id).sort()).toEqual([
      'over-but-active',
      'started-old-deleted',
    ])
    const current = await list('status=all&lifecycle=current&per_page=100')
    expect(current.data.map((item) => item.id)).not.toContain('over-but-active')
    expect(current.meta.pagination.total_items).toBe(6)
  })
})

describe('GET /v1/disruptions text filter', () => {
  beforeEach(async () => {
    await insertDisruption({ publicId: 'linie 5_umleitung', startTime: new Date(now - HOUR) })
    await insertDisruption({ publicId: 'linie 50 umleitung', startTime: new Date(now - HOUR) })
    await insertDisruption({ publicId: 'aufzug 100% defekt', startTime: new Date(now - HOUR) })
  })

  const titles = async (text: string) =>
    (await list(`status=all&text=${encodeURIComponent(text)}`)).data.map((item) => item.id).sort()

  it('matches a substring case-insensitively', async () => {
    expect(await titles('UMLEITUNG')).toEqual(['linie 50 umleitung', 'linie 5_umleitung'])
  })

  it('treats % and _ as literal characters, not wildcards', async () => {
    expect(await titles('%')).toEqual(['aufzug 100% defekt'])
    expect(await titles('5_')).toEqual(['linie 5_umleitung'])
    expect(await titles('\\')).toEqual([])
  })

  it('rejects a text longer than 200 characters', async () => {
    const res = await createApp({ db, logger: pino({ level: 'silent' }) }).request(
      `/v1/disruptions?text=${'a'.repeat(201)}`,
    )
    expect(res.status).toBe(400)
  })
})

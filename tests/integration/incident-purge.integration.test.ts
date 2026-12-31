// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { sql } from 'kysely'
import type { Kysely } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
  countCandidates,
  exportCandidates,
  purgeBatch,
  summarizeCandidates,
} from '../../src/modules/disruptions/incident-purge-repository.js'
import type { PurgeFilter } from '../../src/modules/disruptions/incident-purge-repository.js'
import { INCIDENT_WINDOW } from '../../src/modules/disruptions/domain/incident-window.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { loadTestConfig } from './helpers/test-config.js'

/**
 * Selection, manifest and batched deletion of the June 2024 incident
 * disruptions (cli/purge-incident-disruptions.ts) against a real PostgreSQL:
 * window edges, provider scope, the lifetime filter, the cascades and the
 * explicit external_references clean-up.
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
let operatorId: number
let lineId: number

const FILTER: PurgeFilter = { from: INCIDENT_WINDOW.from, to: INCIDENT_WINDOW.to }
const INSIDE = new Date('2024-06-20T08:00:00Z')

async function insertDisruption(options: {
  publicId: string
  firstSeenAt: Date
  deletedAfterMinutes?: number
  providerId?: string
}): Promise<number> {
  const row = await db
    .insertInto('disruptions')
    .values({
      public_id: options.publicId,
      provider_id: options.providerId ?? 'wiener-linien',
      operator_id: operatorId,
      category_id: -1,
      kind: 'disruption',
      classifier_version: 1,
      is_news: false,
      is_stop_change: false,
      status: options.deletedAfterMinutes === undefined ? 'active' : 'deleted',
      title: `Titel ${options.publicId}`,
      description: 'Beschreibung',
      description_html: '',
      start_time: null,
      first_seen_at: options.firstSeenAt,
      deleted_at:
        options.deletedAfterMinutes === undefined
          ? null
          : new Date(options.firstSeenAt.getTime() + options.deletedAfterMinutes * 60_000),
      content_hash: options.publicId,
      grouping_key: options.publicId,
      provider_meta: JSON.stringify({}),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  const id = Number(row.id)
  await db
    .insertInto('disruption_impacts')
    .values({
      disruption_id: id,
      line_id: lineId,
      precision: 'line',
      sort_order: 0,
      kind_meta: null,
    })
    .execute()
  await db
    .insertInto('disruption_versions')
    .values({
      disruption_id: id,
      version_no: 1,
      content_hash: options.publicId,
      title: `Titel ${options.publicId}`,
      description: 'Beschreibung',
      description_html: '',
      status: 'active',
      start_time: null,
      end_time: null,
      resume_time: null,
      valid_to: null,
      import_run_id: null,
    })
    .execute()
  await db
    .insertInto('disruption_redirects')
    .values({ legacy_id: `legacy-${options.publicId}`, disruption_id: id })
    .execute()
  await db
    .insertInto('external_references')
    .values({
      entity_type: 'disruption',
      entity_id: id,
      provider_id: options.providerId ?? 'wiener-linien',
      external_id: `raw:${options.publicId}`,
      grouping_key: null,
      retired_at: null,
    })
    .execute()
  return id
}

async function count(
  table:
    | 'disruptions'
    | 'disruption_versions'
    | 'disruption_impacts'
    | 'disruption_redirects'
    | 'external_references',
): Promise<number> {
  const row = await db
    .selectFrom(table)
    .select(sql<string>`count(*)`.as('n'))
    .executeTakeFirstOrThrow()
  return Number(row.n)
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
  await sql`TRUNCATE TABLE editorial_notices, external_references, disruption_redirects, disruption_impacts, disruption_versions, disruptions, lines RESTART IDENTITY CASCADE`.execute(
    db,
  )
  operatorId = (
    await db
      .selectFrom('operators')
      .select('id')
      .where('slug', '=', 'wiener-linien')
      .executeTakeFirstOrThrow()
  ).id
  lineId = (
    await db
      .insertInto('lines')
      .values({ operator_id: operatorId, name: '18', mode_id: null, color: null })
      .returning('id')
      .executeTakeFirstOrThrow()
  ).id

  // Candidates: lifetimes 3 min, 10 min, 3 h, never deleted, and one exactly on the window start.
  await insertDisruption({ publicId: 'in-short', firstSeenAt: INSIDE, deletedAfterMinutes: 3 })
  await insertDisruption({
    publicId: 'in-medium',
    firstSeenAt: new Date(INSIDE.getTime() + 1_000),
    deletedAfterMinutes: 10,
  })
  await insertDisruption({
    publicId: 'in-long',
    firstSeenAt: new Date(INSIDE.getTime() + 2_000),
    deletedAfterMinutes: 180,
  })
  await insertDisruption({ publicId: 'in-open', firstSeenAt: new Date(INSIDE.getTime() + 3_000) })
  await insertDisruption({
    publicId: 'at-start',
    firstSeenAt: INCIDENT_WINDOW.from,
    deletedAfterMinutes: 5,
  })
  // Keepers: one millisecond before the start, exactly at the (exclusive) end,
  // another provider inside the window, and a normal one afterwards.
  await insertDisruption({
    publicId: 'before',
    firstSeenAt: new Date(INCIDENT_WINDOW.from.getTime() - 1),
    deletedAfterMinutes: 5,
  })
  await insertDisruption({
    publicId: 'at-end',
    firstSeenAt: INCIDENT_WINDOW.to,
    deletedAfterMinutes: 5,
  })
  await insertDisruption({
    publicId: 'other-provider',
    firstSeenAt: INSIDE,
    deletedAfterMinutes: 5,
    providerId: 'oebb',
  })
  await insertDisruption({
    publicId: 'later',
    firstSeenAt: new Date('2024-07-02T10:00:00Z'),
    deletedAfterMinutes: 60,
  })
})

describe('incident purge', () => {
  it('selects only wiener-linien disruptions inside [from, to)', async () => {
    expect(await countCandidates(db, FILTER)).toBe(5)
  })

  it('narrows to short-lived rows with the lifetime filter', async () => {
    // 3 min, 5 min (at-start) and 10 min; the 3 h and the never-deleted one stay out.
    expect(await countCandidates(db, { ...FILTER, maxLifetimeMinutes: 15 })).toBe(3)
    expect(await countCandidates(db, { ...FILTER, maxLifetimeMinutes: 4 })).toBe(1)
  })

  it('summarizes lifetime classes, days and dependent rows', async () => {
    const summary = await summarizeCandidates(db, FILTER)
    expect(summary.total).toBe(5)
    expect(summary.byLifetime).toEqual({
      '<5min': 1,
      '5-15min': 2,
      '15-60min': 0,
      '>=1h': 1,
      'nie beendet': 1,
    })
    expect(summary.dependents).toMatchObject({
      versions: 5,
      impacts: 5,
      redirects: 5,
      externalReferences: 5,
      editorialNotices: 0,
    })
    expect(summary.byDay.reduce((sum, entry) => sum + entry.count, 0)).toBe(5)
    expect(summary.firstSample[0]!.publicId).toBe('at-start')
  })

  it('counts editorial notices that refer to a candidate', async () => {
    await db
      .insertInto('editorial_notices')
      .values({
        scope_type: 'disruption',
        scope_id: 'in-short',
        title: null,
        text: 'Hinweis',
        text_html: 'Hinweis',
        enabled: true,
        valid_from: null,
        valid_until: null,
      })
      .execute()
    expect((await summarizeCandidates(db, FILTER)).dependents.editorialNotices).toBe(1)
  })

  it('exports one manifest line per candidate, paged, with legacy and external ids', async () => {
    const lines: string[] = []
    const { written, lastId } = await exportCandidates(db, FILTER, 2, async (line) => {
      lines.push(line)
    })
    expect(written).toBe(5)
    expect(lastId).toBeGreaterThan(0)
    const rows = lines.map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(rows.map((row) => row.public_id)).toEqual([
      'in-short',
      'in-medium',
      'in-long',
      'in-open',
      'at-start',
    ])
    expect(rows[0]).toMatchObject({
      type: 'disruption',
      title: 'Titel in-short',
      legacy_ids: ['legacy-in-short'],
      external_ids: ['raw:in-short'],
    })
  })

  it('purges in batches, cascades, and leaves everything else untouched', async () => {
    expect(await purgeBatch(db, FILTER, 2)).toBe(2)
    expect(await purgeBatch(db, FILTER, 2)).toBe(2)
    expect(await purgeBatch(db, FILTER, 2)).toBe(1)
    expect(await purgeBatch(db, FILTER, 2)).toBe(0)
    expect(await countCandidates(db, FILTER)).toBe(0)

    const remaining = await db.selectFrom('disruptions').select('public_id').orderBy('id').execute()
    expect(remaining.map((row) => row.public_id)).toEqual([
      'before',
      'at-end',
      'other-provider',
      'later',
    ])
    // Dependents of the purged rows are gone (cascade + the explicit external_references
    // delete), those of the four keepers are intact.
    expect(await count('disruption_versions')).toBe(4)
    expect(await count('disruption_impacts')).toBe(4)
    expect(await count('disruption_redirects')).toBe(4)
    expect(await count('external_references')).toBe(4)
  })

  it('purges only the short-lived rows when the lifetime filter is set', async () => {
    const filter = { ...FILTER, maxLifetimeMinutes: 15 }
    expect(await purgeBatch(db, filter, 100)).toBe(3)
    expect(await count('disruptions')).toBe(6)
    expect(await count('external_references')).toBe(6)
    const left = await db
      .selectFrom('disruptions')
      .select('public_id')
      .where('public_id', 'like', 'in-%')
      .orderBy('id')
      .execute()
    expect(left.map((row) => row.public_id)).toEqual(['in-long', 'in-open'])
  })

  it('never deletes a row that appears after the manifest (id above maxId)', async () => {
    const { lastId } = await exportCandidates(db, FILTER, 100, async () => {})
    // Created in the window after the export: higher id, so it must survive.
    await insertDisruption({
      publicId: 'late-arrival',
      firstSeenAt: new Date(INSIDE.getTime() + 5_000),
      deletedAfterMinutes: 2,
    })
    const filter = { ...FILTER, maxId: lastId }
    expect(await countCandidates(db, filter)).toBe(5)
    expect(await countCandidates(db, FILTER)).toBe(6)
    expect(await purgeBatch(db, filter, 100)).toBe(5)
    expect(await purgeBatch(db, filter, 100)).toBe(0)
    const left = await db
      .selectFrom('disruptions')
      .select('public_id')
      .where('public_id', 'like', 'late-%')
      .execute()
    expect(left.map((row) => row.public_id)).toEqual(['late-arrival'])
  })
})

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
import { runWienerLinienImportJob } from '../../src/jobs/run-wiener-linien-import.js'
import { validateDisruptionsFeed } from '../../src/modules/disruptions/domain/feed-validator.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { mapDisruptionsFeed } from '../../src/providers/wiener-linien/mapping.js'
import { WienerLinienDisruptionProvider } from '../../src/providers/wiener-linien/wl-client.js'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch.js'
import { loadTestConfig } from './helpers/test-config.js'
import { buildDisruptionsFeed } from './helpers/wl-feed-fixtures.js'

/**
 * Covers ADR-0015's duplicate consolidation against a real Postgres.
 *
 * Reproduces the actual production situation rather than a synthetic one:
 * `planGrouping` already merges same-event entries that arrive together in
 * one tick, so a split cannot be produced through the feed alone. The
 * splits seen in production came from the legacy-history migration, which
 * faithfully ported legacy rows that legacy itself never grouped — each
 * ending up as its own disruption with its own ExternalReference, and
 * therefore matched as a "known" entry on every later tick and never
 * reconsidered by grouping.
 *
 * The seeded row below mimics exactly that: same grouping key and start
 * time as the imported one, its own slug, its own external reference.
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

// startOffsetSeconds is pinned on both entries: buildDisruptionsFeed
// otherwise spaces entries 10_000s apart by index, far outside the 1800s
// grouping window — the two POIs of one real event share a start time.
const FEED_ENTRY = {
  name: 'R100-399',
  title: 'Bauarbeiten',
  description: 'kein Betrieb',
  startOffsetSeconds: 0,
}
const DUPLICATE_EXTERNAL_ID = 'R101-399'
// relatedStops/relatedLines mirror what the "unions relatedStops..." test
// seeds directly via seedMigratedDuplicate's extra param. The known-entries
// reprocessing loop recomputes provider_meta/impacts from the CURRENT
// batch's feed data on every import (see disruptions-repository.ts's
// aggregateGroupEntries) — without this, reprocessing R101-399 here would
// overwrite the seeded [9999]/'U3' with the feed's defaults ([]/'U1')
// before consolidation ever gets a chance to union them.
const DUPLICATE_ENTRY = {
  ...FEED_ENTRY,
  name: DUPLICATE_EXTERNAL_ID,
  relatedStops: [9999],
  relatedLines: ['U3'],
}
const DUPLICATE_SLUG = 'bauarbeiten-2026-01-2'

async function truncateDynamicTables(): Promise<void> {
  await sql`TRUNCATE TABLE disruption_media, disruption_versions, disruption_impacts, disruption_redirects, external_references, disruptions, lines, import_runs, source_status RESTART IDENTITY CASCADE`.execute(
    db,
  )
}

function runImport(fetchImpl: typeof fetch) {
  return runWienerLinienImportJob({
    db,
    logger,
    provider: new WienerLinienDisruptionProvider(
      {
        disruptionsFeedUrl: config.WL_DISRUPTIONS_FEED_URL,
        newsFeedUrl: config.WL_NEWS_FEED_URL,
        connectTimeoutMs: config.HTTP_CONNECT_TIMEOUT_MS,
        totalTimeoutMs: config.HTTP_TOTAL_TIMEOUT_MS,
        maxBytes: config.HTTP_MAX_RESPONSE_BYTES,
      },
      fetchImpl,
    ),
    source: 'wl_traffic',
    providerId: 'wiener-linien',
    operatorSlug: 'wiener-linien',
    categoryScope: 'traffic',
    validate: validateDisruptionsFeed,
    map: mapDisruptionsFeed,
    importRunRetentionDays: config.IMPORT_RUN_RETENTION_DAYS,
    sanitizeMediaUrlPrefix: config.MEDIA_URL_PREFIX,
  })
}

function fetchForFeed(feed: unknown): typeof fetch {
  return fakeFetch({ [config.WL_DISRUPTIONS_FEED_URL]: jsonResponse(feed) })
}

/** Clones the imported disruption the way the legacy migration would have: same content, own slug, own external reference. */
async function seedMigratedDuplicate(
  publicId: string,
  confirmationCount: number,
  extra?: { relatedStops?: number[]; lineId?: number },
): Promise<number> {
  const original = await db
    .selectFrom('disruptions')
    .selectAll()
    .orderBy('id')
    .executeTakeFirstOrThrow()

  const inserted = await db
    .insertInto('disruptions')
    .values({
      public_id: publicId,
      provider_id: original.provider_id,
      operator_id: original.operator_id,
      category_id: original.category_id,
      kind: original.kind,
      classifier_version: original.classifier_version,
      is_news: original.is_news,
      is_stop_change: original.is_stop_change,
      status: 'active',
      title: original.title,
      description: original.description,
      description_html: original.description_html,
      start_time: original.start_time,
      end_time: original.end_time,
      resume_time: original.resume_time,
      content_hash: original.content_hash,
      grouping_key: original.grouping_key,
      confirmation_count: confirmationCount,
      ...(extra?.relatedStops !== undefined
        ? { provider_meta: JSON.stringify({ relatedStops: extra.relatedStops }) }
        : {}),
    })
    .returning('id')
    .executeTakeFirstOrThrow()

  await db
    .insertInto('external_references')
    .values({
      entity_type: 'disruption',
      entity_id: inserted.id,
      provider_id: 'wiener-linien',
      external_id: DUPLICATE_EXTERNAL_ID,
    })
    .execute()

  if (extra?.lineId !== undefined) {
    await db
      .insertInto('disruption_impacts')
      .values({
        disruption_id: inserted.id,
        line_id: extra.lineId,
        precision: 'line',
        sort_order: 0,
        kind_meta: null,
      })
      .execute()
  }

  return inserted.id
}

async function insertLine(name: string): Promise<number> {
  const operator = await db
    .selectFrom('operators')
    .select('id')
    .where('slug', '=', 'wiener-linien')
    .executeTakeFirstOrThrow()
  const row = await db
    .insertInto('lines')
    .values({ operator_id: operator.id, name, mode_id: null, color: null })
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
  await truncateDynamicTables()
})

describe('duplicate consolidation (ADR-0015)', () => {
  it('folds a migration-seeded duplicate into the canonical row on the next import', async () => {
    const feed = buildDisruptionsFeed([FEED_ENTRY])
    await runImport(fetchForFeed(feed))

    const canonical = await db
      .selectFrom('disruptions')
      .select(['id', 'public_id'])
      .executeTakeFirstOrThrow()
    const duplicateId = await seedMigratedDuplicate(DUPLICATE_SLUG, 0)

    // Both rows are present and both are reachable via their own external
    // reference — the exact production state before consolidation.
    expect(duplicateId).not.toBe(canonical.id)

    // The feed now carries both POIs, mirroring Wiener Linien emitting one
    // entry per affected stop for the same event.
    const outcome = await runImport(
      fetchForFeed(buildDisruptionsFeed([FEED_ENTRY, DUPLICATE_ENTRY])),
    )
    expect(outcome).toBe('success')

    const remaining = await db.selectFrom('disruptions').select(['id', 'public_id']).execute()
    expect(remaining).toHaveLength(1)
    expect(remaining[0]?.id).toBe(canonical.id)

    // Every external reference now points at the surviving row, which is
    // what stops the next tick from recreating the split.
    const refs = await db
      .selectFrom('external_references')
      .select(['external_id', 'entity_id'])
      .execute()
    expect(refs).toHaveLength(2)
    expect(refs.every((r) => r.entity_id === canonical.id)).toBe(true)
  })

  it('keeps the removed slug resolvable via a 301 redirect', async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    const canonical = await db
      .selectFrom('disruptions')
      .select(['id', 'public_id'])
      .executeTakeFirstOrThrow()
    await seedMigratedDuplicate(DUPLICATE_SLUG, 0)

    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY, DUPLICATE_ENTRY])))

    const app = createApp({ db, logger })
    const res = await app.request(`/v1/disruptions/${DUPLICATE_SLUG}`)

    expect(res.status).toBe(301)
    expect(res.headers.get('location')).toBe(`/v1/disruptions/${canonical.public_id}`)
  })

  it('carries the merged rows confirmation counts over to the canonical row', async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    await db.updateTable('disruptions').set({ confirmation_count: 2 }).execute()
    await seedMigratedDuplicate(DUPLICATE_SLUG, 5)

    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY, DUPLICATE_ENTRY])))

    const survivor = await db
      .selectFrom('disruptions')
      .select('confirmation_count')
      .executeTakeFirstOrThrow()
    expect(survivor.confirmation_count).toBe(7)
  })

  it("unions the duplicate's relatedStops and line into the canonical row instead of dropping them on delete", async () => {
    // The consolidation hard-deletes the duplicate (cascading its own
    // disruption_impacts) — without unioning first, whatever RBL/line only
    // the duplicate carried would silently vanish, recreating the same
    // over-inclusion/under-inclusion bug ADR-0023 exists to fix, just via
    // this repair path instead of the normal import one.
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    const canonical = await db
      .selectFrom('disruptions')
      .select(['id', 'public_id'])
      .executeTakeFirstOrThrow()
    const otherLineId = await insertLine('U3')
    await seedMigratedDuplicate(DUPLICATE_SLUG, 0, { relatedStops: [9999], lineId: otherLineId })

    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY, DUPLICATE_ENTRY])))

    const survivor = await db
      .selectFrom('disruptions')
      .select(['id', 'provider_meta'])
      .executeTakeFirstOrThrow()
    expect(survivor.id).toBe(canonical.id)
    expect((survivor.provider_meta as { relatedStops: number[] }).relatedStops).toEqual([9999])

    const impacts = await db
      .selectFrom('disruption_impacts')
      .innerJoin('lines', 'lines.id', 'disruption_impacts.line_id')
      .select('lines.name as name')
      .where('disruption_impacts.disruption_id', '=', canonical.id)
      .execute()
    expect(impacts.map((i) => i.name).sort()).toEqual(['U1', 'U3'])
  })

  it('leaves genuinely distinct events alone', async () => {
    // Same title/content but start times far outside the grouping window —
    // e.g. two separate maintenance windows at the same station.
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          { ...FEED_ENTRY, name: 'R100-1', startOffsetSeconds: 0 },
          { ...FEED_ENTRY, name: 'R100-2', startOffsetSeconds: 100_000 },
        ]),
      ),
    )

    expect(await db.selectFrom('disruptions').selectAll().execute()).toHaveLength(2)
  })

  it('folds a stop notice re-appearing hours later while the same text still runs (Nachtrag 2026-12-02)', async () => {
    // 26E "Busse halten / Hoßplatz 11", 2026-12-02: running since midnight,
    // the same text on further displays from 14:46, both until 23:59.
    const end = new Date(Date.UTC(2099, 0, 1))
    const notice = {
      title: 'Busse halten\nHoßplatz 11',
      description: 'Busse halten\nHoßplatz 11',
      relatedLines: ['26E'],
      endAt: end,
    }
    await runImport(
      fetchForFeed(buildDisruptionsFeed([{ ...notice, name: 'R1-26E', startOffsetSeconds: 0 }])),
    )
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          { ...notice, name: 'R1-26E', startOffsetSeconds: 0 },
          { ...notice, name: 'R2-26E', startOffsetSeconds: 14 * 3600 + 46 * 60 },
        ]),
      ),
    )

    const rows = await db.selectFrom('disruptions').select(['id', 'public_id']).execute()
    expect(rows).toHaveLength(1)
    const refs = await db
      .selectFrom('external_references')
      .select(['external_id', 'entity_id'])
      .where('retired_at', 'is', null)
      .execute()
    expect(refs.map((r) => r.entity_id)).toEqual([rows[0]!.id, rows[0]!.id])
  })

  it('keeps the same text on another line apart (Nachtrag 2026-12-02)', async () => {
    const end = new Date(Date.UTC(2099, 0, 1))
    const notice = { title: 'Busse halten\nHoßplatz 11', endAt: end }
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          { ...notice, name: 'R1-26E', relatedLines: ['26E'], startOffsetSeconds: 0 },
          { ...notice, name: 'R2-25', relatedLines: ['25'], startOffsetSeconds: 6 * 3600 },
        ]),
      ),
    )

    expect(await db.selectFrom('disruptions').selectAll().execute()).toHaveLength(2)
  })

  it('keeps acute stop notices with the same text an hour apart separate (Nachtrag 2026-12-02)', async () => {
    const end = new Date(Date.UTC(2099, 0, 1))
    const notice = {
      title: 'Fahrtbehinderung\nwegen Rettungseinsatz',
      relatedLines: ['46'],
      endAt: end,
    }
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          { ...notice, name: 'R1-46', startOffsetSeconds: 0 },
          { ...notice, name: 'R2-46', startOffsetSeconds: 3600 },
        ]),
      ),
    )

    expect(await db.selectFrom('disruptions').selectAll().execute()).toHaveLength(2)
  })
})

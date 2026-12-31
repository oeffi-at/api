// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { sql } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import pino from 'pino'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createApp } from '../../src/app/app.js'
import { validateDisruptionsFeed } from '../../src/modules/disruptions/domain/feed-validator.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { mapDisruptionsFeed } from '../../src/providers/wiener-linien/mapping.js'
import { WienerLinienDisruptionProvider } from '../../src/providers/wiener-linien/wl-client.js'
import { runWienerLinienImportJob } from '../../src/jobs/run-wiener-linien-import.js'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch.js'
import { loadTestConfig } from './helpers/test-config.js'
import { buildDisruptionsFeed, buildEmptyDisruptionsFeed } from './helpers/wl-feed-fixtures.js'
import type { DisruptionEntrySpec } from './helpers/wl-feed-fixtures.js'
import { effectiveGroupEnd } from '../../src/modules/disruptions/domain/member-lifecycle.js'
import type { Kysely } from 'kysely'
import {
  pruneRawVersions,
  rawVersionsUsage,
} from '../../src/modules/disruptions/raw-versions-repository.js'

/**
 * End-to-end coverage of the Wiener-Linien vertical slice's core
 * acceptance criteria (original rebuild plan, Phase 2):
 *
 *  - repeated import is idempotent
 *  - unchanged data creates no new version
 *  - a broken/empty feed does not terminate existing disruptions
 *  - API responses match the documented shape (list vs. detail)
 *
 * Runs a real import job against a real Postgres (see docker-compose.yml /
 * CI's postgres service), with only the outbound HTTP fetch faked (see
 * helpers/fake-fetch.ts) — everything from feed validation through
 * persistence to the HTTP API is the genuine code path.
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

async function truncateDynamicTables(): Promise<void> {
  await sql`TRUNCATE TABLE disruption_media, disruption_versions, disruption_impacts, external_references, disruptions, lines, import_runs, source_status, monitor_platforms, monitor_stations RESTART IDENTITY CASCADE`.execute(
    db,
  )
}

async function countRows(
  table: 'disruptions' | 'disruption_versions' | 'import_runs' | 'external_references',
): Promise<number> {
  const row = await db
    .selectFrom(table)
    .select(({ fn }) => fn.countAll<string>().as('count'))
    .executeTakeFirst()
  return Number(row?.count ?? 0)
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

describe('raw feed object per version (ADR-0052)', () => {
  it('stores the unchanged trafficInfo with every new version, and prunes it after the retention', async () => {
    const first = buildDisruptionsFeed([
      { name: 'abc-1', title: 'U1: Verspätungen', description: 'Erste Beschreibung' },
    ])
    await runImport(fetchForFeed(first))
    const changed = buildDisruptionsFeed([
      { name: 'abc-1', title: 'U1: Verspätungen', description: 'Zweite Beschreibung' },
    ])
    await runImport(fetchForFeed(changed))
    // Unchanged content: no new version, so nothing new stored either.
    await runImport(fetchForFeed(changed))

    const versions = await db
      .selectFrom('disruption_versions')
      .select(['id', 'version_no', 'raw'])
      .orderBy('version_no')
      .execute()
    expect(versions.map((v) => v.version_no)).toEqual([1, 2])
    const feedInfo = (feed: unknown) =>
      (feed as { data: { trafficInfos: unknown[] } }).data.trafficInfos[0]
    expect(versions[0]!.raw).toEqual(feedInfo(first))
    expect(versions[1]!.raw).toEqual(feedInfo(changed))

    // Not part of the public API.
    const app = createApp({ db, logger: pino({ level: 'silent' }) })
    const list = await (await app.request('/v1/disruptions?status=all')).text()
    expect(list).not.toContain('"raw"')
    const { public_id } = await db
      .selectFrom('disruptions')
      .select('public_id')
      .executeTakeFirstOrThrow()
    const detail = await (await app.request(`/v1/disruptions/${public_id}`)).text()
    expect(detail).toContain('Zweite Beschreibung')
    expect(detail).not.toContain('"raw"')

    await db
      .updateTable('disruption_versions')
      .set({ valid_from: new Date('2025-01-01T00:00:00Z') })
      .where('id', '=', versions[0]!.id)
      .execute()
    const cutoff = new Date('2025-06-01T00:00:00Z')
    expect(await rawVersionsUsage(db, cutoff)).toMatchObject({ withRaw: 2, prunable: 1 })
    expect(await pruneRawVersions(db, cutoff)).toBe(1)
    const after = await db
      .selectFrom('disruption_versions')
      .select(['version_no', 'raw', 'title'])
      .orderBy('version_no')
      .execute()
    expect(after[0]).toMatchObject({ version_no: 1, raw: null, title: 'U1: Verspätungen' })
    expect(after[1]!.raw).toEqual(feedInfo(changed))
  })
})

describe('Wiener Linien disruptions import — idempotency and versioning', () => {
  it('creates one disruption on first import', async () => {
    const outcome = await runImport(
      fetchForFeed(buildDisruptionsFeed([{ name: 'abc-1', title: 'U1: Verspätungen' }])),
    )

    expect(outcome).toBe('success')
    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('disruption_versions')).toBe(1)
    expect(await countRows('external_references')).toBe(1)
  })

  it('is idempotent: re-importing the identical feed creates no new rows', async () => {
    const feed = buildDisruptionsFeed([{ name: 'abc-1', title: 'U1: Verspätungen' }])

    await runImport(fetchForFeed(feed))
    const outcome = await runImport(fetchForFeed(feed))

    expect(outcome).toBe('success')
    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('disruption_versions')).toBe(1)
    expect(await countRows('external_references')).toBe(1)
  })

  it('does not create a new version when content is unchanged', async () => {
    const feed = buildDisruptionsFeed([
      { name: 'abc-1', title: 'U1: Verspätungen', description: 'Erste Beschreibung' },
    ])

    await runImport(fetchForFeed(feed))
    await runImport(fetchForFeed(feed))
    await runImport(fetchForFeed(feed))

    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('disruption_versions')).toBe(1)
  })

  it('resyncs provider_meta.relatedStops on re-import even when visible content is unchanged', async () => {
    // Same reasoning as line-association resync just above: relatedStops
    // (ADR-0023) can change on the live feed independently of
    // title/description — e.g. a legacy-migrated row whose provider_meta
    // never carried relatedStops at all. Without this resync, such a row
    // would be permanently misclassified as line-wide by
    // GET /v1/monitor/stations/{id}/disruptions no matter what the live
    // feed says, because contentHash-equal reimports used to skip
    // provider_meta entirely.
    const withoutRelatedStops = buildDisruptionsFeed([
      { name: 'abc-1', title: 'U1: Verspätungen', description: 'Gleiche Beschreibung' },
    ])
    const withRelatedStops = buildDisruptionsFeed([
      {
        name: 'abc-1',
        title: 'U1: Verspätungen',
        description: 'Gleiche Beschreibung',
        relatedStops: [4911],
      },
    ])

    await runImport(fetchForFeed(withoutRelatedStops))
    await runImport(fetchForFeed(withRelatedStops))

    // Still the same disruption, same version — content genuinely unchanged.
    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('disruption_versions')).toBe(1)

    const row = await db.selectFrom('disruptions').select('provider_meta').executeTakeFirstOrThrow()
    expect(row.provider_meta).toMatchObject({ relatedStops: [4911] })
  })

  it('unions relatedStops across group members created together in one import, instead of the last one winning', async () => {
    // Same title/description/category/priority/owner (all baked into
    // buildDisruptionsFeed) and start times within the 1800s grouping
    // window (domain/grouping.ts) — these two entries group into one
    // disruption on first import (the "create new group" path in
    // importDisruptionsBatch), which used to persist only the anchor
    // entry's relatedStops and silently drop the other member's.
    const feed = buildDisruptionsFeed([
      {
        name: 'group-a',
        title: 'Bauarbeiten Hauptstrasse',
        description: 'Gleiche Beschreibung',
        startOffsetSeconds: 0,
        relatedStops: [1111],
      },
      {
        name: 'group-b',
        title: 'Bauarbeiten Hauptstrasse',
        description: 'Gleiche Beschreibung',
        startOffsetSeconds: 60,
        relatedStops: [2222],
      },
    ])

    await runImport(fetchForFeed(feed))

    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('external_references')).toBe(2)
    const row = await db.selectFrom('disruptions').select('provider_meta').executeTakeFirstOrThrow()
    const relatedStops = (row.provider_meta as { relatedStops: number[] }).relatedStops
    expect([...relatedStops].sort()).toEqual([1111, 2222])
  })

  it('unions relatedStops when a later import attaches a new entry to an already-persisted group', async () => {
    const first = buildDisruptionsFeed([
      {
        name: 'group-c',
        title: 'Bauarbeiten Nebenstrasse',
        description: 'Gleiche Beschreibung',
        startOffsetSeconds: 0,
        relatedStops: [3333],
      },
    ])
    await runImport(fetchForFeed(first))

    const second = buildDisruptionsFeed([
      {
        name: 'group-c',
        title: 'Bauarbeiten Nebenstrasse',
        description: 'Gleiche Beschreibung',
        startOffsetSeconds: 0,
        relatedStops: [3333],
      },
      {
        name: 'group-d',
        title: 'Bauarbeiten Nebenstrasse',
        description: 'Gleiche Beschreibung',
        startOffsetSeconds: 60,
        relatedStops: [4444],
      },
    ])
    await runImport(fetchForFeed(second))

    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('external_references')).toBe(2)
    const row = await db.selectFrom('disruptions').select('provider_meta').executeTakeFirstOrThrow()
    const relatedStops = (row.provider_meta as { relatedStops: number[] }).relatedStops
    expect([...relatedStops].sort()).toEqual([3333, 4444])
  })

  it('does not terminate an existing group when only a new entry attaches to it in the same run', async () => {
    // Isolates the attach path from the known-entries path: group-e's own
    // external reference does NOT reappear in the second feed at all, so
    // the only way this disruption gets touched in the second run is via
    // planGrouping's 'attach' decision for group-f. The previous test above
    // masks this because group-c's own entry keeps reappearing, which
    // touches it via the known-entries loop regardless of the attach
    // branch's own bookkeeping.
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          {
            name: 'group-e',
            title: 'Bauarbeiten Seitengasse',
            description: 'Gleiche Beschreibung',
            startOffsetSeconds: 0,
          },
        ]),
      ),
    )
    const original = await db
      .selectFrom('disruptions')
      .select(['id', 'status'])
      .executeTakeFirstOrThrow()
    expect(original.status).toBe('active')

    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          {
            name: 'group-f',
            title: 'Bauarbeiten Seitengasse',
            description: 'Gleiche Beschreibung',
            startOffsetSeconds: 0,
          },
        ]),
      ),
    )

    expect(await countRows('disruptions')).toBe(1)
    const survivor = await db
      .selectFrom('disruptions')
      .select(['id', 'status'])
      .executeTakeFirstOrThrow()
    expect(survivor.id).toBe(original.id)
    expect(survivor.status).toBe('active')
  })

  it("aggregates line ids across group members reporting different lines, not just the anchor's", async () => {
    // Grouping's key excludes line names entirely (categoryId/priority/
    // owner/title/description only — see domain/content-hash.ts's
    // computeGroupingKey), so two same-key entries can legitimately report
    // different lines and still land in one group. Persisting only the
    // anchor's line would make GET /v1/monitor/stations/{id}/disruptions'
    // line-id prefilter silently drop this disruption at every station
    // served only by the non-anchor line, even after the relatedStops
    // union fix above.
    const feed = buildDisruptionsFeed([
      {
        name: 'multiline-a',
        title: 'Bauarbeiten Kreuzung',
        description: 'Gleiche Beschreibung',
        startOffsetSeconds: 0,
        relatedLines: ['U1'],
      },
      {
        name: 'multiline-b',
        title: 'Bauarbeiten Kreuzung',
        description: 'Gleiche Beschreibung',
        startOffsetSeconds: 60,
        relatedLines: ['U3'],
      },
    ])

    await runImport(fetchForFeed(feed))

    expect(await countRows('disruptions')).toBe(1)
    const disruption = await db.selectFrom('disruptions').select('id').executeTakeFirstOrThrow()
    const impacts = await db
      .selectFrom('disruption_impacts')
      .innerJoin('lines', 'lines.id', 'disruption_impacts.line_id')
      .select('lines.name as name')
      .where('disruption_impacts.disruption_id', '=', disruption.id)
      .execute()
    expect(impacts.map((i) => i.name).sort()).toEqual(['U1', 'U3'])
  })

  it('recomputes relatedStops from the current feed instead of accumulating history', async () => {
    // The exact scenario from review: relatedStops narrows from [1111] to
    // [2222] with visible content unchanged (same title/description, so
    // content-hash still matches — the "unchanged" branch). A history-
    // preserving merge would keep 1111 attached forever even though no
    // current entry attests to it any more, recreating the over-inclusion
    // bug this endpoint exists to fix.
    const first = buildDisruptionsFeed([
      {
        name: 'shrink-1',
        title: 'Aufzug Karlsplatz',
        description: 'Gleiche Beschreibung',
        relatedStops: [1111],
      },
    ])
    await runImport(fetchForFeed(first))

    const second = buildDisruptionsFeed([
      {
        name: 'shrink-1',
        title: 'Aufzug Karlsplatz',
        description: 'Gleiche Beschreibung',
        relatedStops: [2222],
      },
    ])
    await runImport(fetchForFeed(second))

    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('disruption_versions')).toBe(1)
    const row = await db.selectFrom('disruptions').select('provider_meta').executeTakeFirstOrThrow()
    expect((row.provider_meta as { relatedStops: number[] }).relatedStops).toEqual([2222])
  })

  it('creates a new version when the description genuinely changes', async () => {
    const v1 = buildDisruptionsFeed([
      { name: 'abc-1', title: 'U1: Verspätungen', description: 'Erste Beschreibung' },
    ])
    const v2 = buildDisruptionsFeed([
      { name: 'abc-1', title: 'U1: Verspätungen', description: 'Zweite Beschreibung' },
    ])

    await runImport(fetchForFeed(v1))
    await runImport(fetchForFeed(v2))

    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('disruption_versions')).toBe(2)
  })

  it('marks a disruption deleted once it is missing from two consecutive accepted feeds (small dataset, within the deletion-guard absolute threshold)', async () => {
    await runImport(
      fetchForFeed(buildDisruptionsFeed([{ name: 'abc-1', title: 'U1: Verspätungen' }])),
    )

    // ADR-0035: negative member knowledge needs two consecutive accepted
    // snapshots — the first miss only marks the member pending.
    await runImport(fetchForFeed(buildEmptyDisruptionsFeed()))
    const afterFirstMiss = await db
      .selectFrom('disruptions')
      .select(['status'])
      .executeTakeFirstOrThrow()
    expect(afterFirstMiss.status).toBe('active')

    await runImport(fetchForFeed(buildEmptyDisruptionsFeed()))
    const row = await db.selectFrom('disruptions').select(['status']).executeTakeFirstOrThrow()
    expect(row.status).toBe('deleted')
  })

  it('does not keep versioning a re-grouped, content-unchanged multi-member group on every repeated import (regression: aggregateGroupTimes)', async () => {
    // Same group-a/group-b shape as the relatedStops-union test above —
    // two members sharing title/description/category/priority/owner but
    // each with their own startOffsetSeconds. Before aggregateGroupTimes,
    // each member's own unaggregated startTime fed into contentHash, so
    // reprocessing this exact, otherwise-unchanged feed on every later tick
    // still flipped content_hash back and forth between the two members'
    // values and inserted a new disruption_versions row every single time —
    // this is the version-churn half of the "duplicate messages"/"weird
    // history" bug reported live on wien.öffi.at disruption detail pages.
    // A real Wiener-Linien poll
    // resends the unchanged feed roughly every 5 minutes — three repeated imports here stand in for
    // three such ticks.
    const feed = buildDisruptionsFeed([
      {
        name: 'churn-a',
        title: 'Bauarbeiten Ringstrasse',
        description: 'Gleiche Beschreibung',
        startOffsetSeconds: 0,
        relatedStops: [5555],
      },
      {
        name: 'churn-b',
        title: 'Bauarbeiten Ringstrasse',
        description: 'Gleiche Beschreibung',
        startOffsetSeconds: 60,
        relatedStops: [6666],
      },
    ])

    await runImport(fetchForFeed(feed))
    const afterFirst = await db
      .selectFrom('disruptions')
      .select(['start_time', 'end_time'])
      .executeTakeFirstOrThrow()

    await runImport(fetchForFeed(feed))
    await runImport(fetchForFeed(feed))

    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('disruption_versions')).toBe(1)
    const afterThird = await db
      .selectFrom('disruptions')
      .select(['start_time', 'end_time'])
      .executeTakeFirstOrThrow()
    expect(afterThird).toEqual(afterFirst)
  })

  it('does not keep versioning a group on every repeated import after a new member attaches to it (regression: aggregateGroupTimes, attach path)', async () => {
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          {
            name: 'churn-c',
            title: 'Bauarbeiten Donaukanal',
            description: 'Gleiche Beschreibung',
            startOffsetSeconds: 0,
          },
        ]),
      ),
    )

    const attachFeed = buildDisruptionsFeed([
      {
        name: 'churn-c',
        title: 'Bauarbeiten Donaukanal',
        description: 'Gleiche Beschreibung',
        startOffsetSeconds: 0,
      },
      {
        name: 'churn-d',
        title: 'Bauarbeiten Donaukanal',
        description: 'Gleiche Beschreibung',
        startOffsetSeconds: 60,
      },
    ])
    await runImport(fetchForFeed(attachFeed))
    const versionsAfterAttach = await countRows('disruption_versions')

    await runImport(fetchForFeed(attachFeed))
    await runImport(fetchForFeed(attachFeed))

    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('disruption_versions')).toBe(versionsAfterAttach)
  })
})

describe('Wiener Linien disruptions import — kill-group split (ADR-0028)', () => {
  it('splits a member out into its own disruption once its content stops matching the group it was grouped into', async () => {
    // Tick 1: two genuinely identical per-stop POIs for the same real event
    // group into one disruption (ADR-0015's intended case).
    const grouped = buildDisruptionsFeed([
      {
        name: 'member-a',
        title: 'Gleisbauarbeiten',
        description: 'Ersatzverkehr',
        startOffsetSeconds: 0,
      },
      {
        name: 'member-b',
        title: 'Gleisbauarbeiten',
        description: 'Ersatzverkehr',
        startOffsetSeconds: 100,
      },
    ])
    await runImport(fetchForFeed(grouped))
    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('external_references')).toBe(2)

    // Tick 2: "member-b" now words its message differently — same cause
    // (construction), so not an identity break (ADR-0037), but its grouping
    // key no longer matches "member-a". "member-a" is unchanged and is the
    // older of the two, so it keeps the original row. (A switch to an
    // unrelated cause is caught earlier by the identity check — see the
    // ADR-0037 tests below.)
    const diverged = buildDisruptionsFeed([
      {
        name: 'member-a',
        title: 'Gleisbauarbeiten',
        description: 'Ersatzverkehr',
        startOffsetSeconds: 0,
      },
      {
        name: 'member-b',
        title: 'Gleisbauarbeiten',
        description: 'Busse halten Ersatzhaltestelle Donaufelder Straße',
        startOffsetSeconds: 100,
      },
    ])
    await runImport(fetchForFeed(diverged))

    expect(await countRows('disruptions')).toBe(2)
    expect(await countRows('external_references')).toBe(2)

    const rows = await db.selectFrom('disruptions').select(['title', 'description']).execute()
    expect(rows).toContainEqual(
      expect.objectContaining({ title: 'Gleisbauarbeiten', description: 'Ersatzverkehr' }),
    )
    expect(rows).toContainEqual(
      expect.objectContaining({
        title: 'Gleisbauarbeiten',
        description: 'Busse halten Ersatzhaltestelle Donaufelder Straße',
      }),
    )

    // Re-importing the diverged state again must be a no-op (idempotent) —
    // the split must not repeat itself on every subsequent tick.
    await runImport(fetchForFeed(diverged))
    expect(await countRows('disruptions')).toBe(2)
  })

  it('keeps a group intact when all members still agree, even across several ticks', async () => {
    const grouped = buildDisruptionsFeed([
      {
        name: 'stop-1',
        title: 'Gleisbauarbeiten',
        description: 'Ersatzverkehr',
        startOffsetSeconds: 0,
      },
      {
        name: 'stop-2',
        title: 'Gleisbauarbeiten',
        description: 'Ersatzverkehr',
        startOffsetSeconds: 50,
      },
      {
        name: 'stop-3',
        title: 'Gleisbauarbeiten',
        description: 'Ersatzverkehr',
        startOffsetSeconds: 100,
      },
    ])
    await runImport(fetchForFeed(grouped))
    await runImport(fetchForFeed(grouped))
    await runImport(fetchForFeed(grouped))

    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('external_references')).toBe(3)
  })

  it('re-clusters two diverging members that still agree with each other into one new disruption, not two', async () => {
    const grouped = buildDisruptionsFeed([
      { name: 'a', title: 'Gleisbauarbeiten', description: 'Ersatzverkehr', startOffsetSeconds: 0 },
      {
        name: 'b',
        title: 'Gleisbauarbeiten',
        description: 'Ersatzverkehr',
        startOffsetSeconds: 50,
      },
      {
        name: 'c',
        title: 'Gleisbauarbeiten',
        description: 'Ersatzverkehr',
        startOffsetSeconds: 100,
      },
    ])
    await runImport(fetchForFeed(grouped))

    // "b" and "c" both switch to the same new, different content — "a"
    // (the oldest) stays behind as the survivor.
    const diverged = buildDisruptionsFeed([
      { name: 'a', title: 'Gleisbauarbeiten', description: 'Ersatzverkehr', startOffsetSeconds: 0 },
      { name: 'b', title: 'Zugausfall', description: 'Signalstoerung', startOffsetSeconds: 50 },
      { name: 'c', title: 'Zugausfall', description: 'Signalstoerung', startOffsetSeconds: 100 },
    ])
    await runImport(fetchForFeed(diverged))

    expect(await countRows('disruptions')).toBe(2)
    const newRow = await db
      .selectFrom('disruptions')
      .selectAll()
      .where('title', '=', 'Zugausfall')
      .executeTakeFirstOrThrow()
    const refs = await db
      .selectFrom('external_references')
      .select('external_id')
      .where('entity_id', '=', newRow.id)
      .execute()
    expect(refs.map((r) => r.external_id).sort()).toEqual(['b', 'c'])
  })

  it('does not let a stale, already-retired member contaminate a later kill-group split decision (regression: allMembersByDisruptionId missing retired_at filter)', async () => {
    // Tick 1: 'x' alone creates ORIG.
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          { name: 'x', title: 'Ausfall', description: 'Wegen Bauarbeiten', categoryId: 10 },
        ]),
      ),
    )
    const orig = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()

    // Tick 2: 'a' joins the same group (matching content, inside the 1800s
    // grouping window).
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          { name: 'x', title: 'Ausfall', description: 'Wegen Bauarbeiten', categoryId: 10 },
          {
            name: 'a',
            title: 'Ausfall',
            description: 'Wegen Bauarbeiten',
            categoryId: 10,
            startOffsetSeconds: 100,
          },
        ]),
      ),
    )
    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('external_references')).toBe(2)

    // Tick 3: 'x' now names a different cause (construction → accident) —
    // ADR-0037 identity divergence retires x's reference (entity_id stays
    // ORIG, retired_at set) and splits x off into its own new disruption.
    // 'a' is unchanged and stays with ORIG.
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          {
            name: 'x',
            title: 'Fahrtbehinderung / Verkehrsunfall',
            description: 'Verkehrsunfall',
            categoryId: 11,
          },
          {
            name: 'a',
            title: 'Ausfall',
            description: 'Wegen Bauarbeiten',
            categoryId: 10,
            startOffsetSeconds: 100,
          },
        ]),
      ),
    )
    expect(await countRows('disruptions')).toBe(2)
    const staleRef = await db
      .selectFrom('external_references')
      .select(['entity_id', 'retired_at'])
      .where('external_id', '=', 'x')
      .where('entity_id', '=', orig.id)
      .executeTakeFirstOrThrow()
    expect(staleRef.retired_at).not.toBeNull()

    // Tick 4: 'a' — the ONLY genuinely live member of ORIG — reports new
    // wording for the same cause (so ADR-0037 treats it as a continuation,
    // not a divergence). Without the retired_at filter,
    // allMembersByDisruptionId would still see x's stale row (entity_id
    // still ORIG, frozen grouping_key from before it diverged, and an
    // earlier first_seen_at than a's), compute two distinct grouping keys,
    // pick x's stale entry as the group's "oldest" survivor, and wrongly
    // split 'a' itself out into a brand-new disruption — leaving ORIG's
    // content stale and orphaned.
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          {
            name: 'a',
            title: 'Zugausfall',
            description: 'Wegen Bauarbeiten bis Betriebsschluss',
            categoryId: 10,
            startOffsetSeconds: 100,
          },
        ]),
      ),
    )

    expect(await countRows('disruptions')).toBe(2) // still just ORIG (a, updated) + x's split-off disruption
    const updatedOrig = await db
      .selectFrom('disruptions')
      .selectAll()
      .where('id', '=', orig.id)
      .executeTakeFirstOrThrow()
    expect(updatedOrig.title).toBe('Zugausfall')
    expect(updatedOrig.description).toBe('Wegen Bauarbeiten bis Betriebsschluss')

    const aRef = await db
      .selectFrom('external_references')
      .select(['entity_id', 'retired_at'])
      .where('external_id', '=', 'a')
      .executeTakeFirstOrThrow()
    expect(aRef.entity_id).toBe(orig.id)
    expect(aRef.retired_at).toBeNull()
  })
})

describe('Wiener Linien disruptions import — external id reuse and disruption identity (ADR-0024)', () => {
  const DAY_MS = 24 * 60 * 60 * 1000

  // Since ADR-0037, content age is no split signal any more — these tests
  // split because their texts name different causes. The backdating is kept
  // to show that it no longer matters, not because it is required.
  async function backdateLastChangedAt(disruptionId: number, msAgo: number): Promise<void> {
    await db
      .updateTable('disruptions')
      .set({ last_changed_at: new Date(Date.now() - msAgo) })
      .where('id', '=', disruptionId)
      .execute()
  }

  it('splits three unrelated real-world events sharing one reused external_id into three disruptions (live-observed case)', async () => {
    // Real production sequence documented in
    // docs/adr/0024-external-id-reuse-and-disruption-identity.md: one
    // Wiener-Linien id ("43-...") represented a track-construction notice,
    // then weeks later a power outage, then weeks later a traffic
    // accident. Reused here as "R1748-399" with three distinct categories.
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          {
            name: 'R1748-399',
            title: 'Gleisbauarbeiten',
            description: 'Ersatzverkehr auf Linie 43A',
            categoryId: 10,
          },
        ]),
      ),
    )
    expect(await countRows('disruptions')).toBe(1)
    const first = await db
      .selectFrom('disruptions')
      .select(['id', 'public_id'])
      .executeTakeFirstOrThrow()
    await backdateLastChangedAt(first.id, 3 * DAY_MS)

    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          {
            name: 'R1748-399',
            title: 'Fahrtbehinderung wegen Stromstörung',
            description: 'Stromstörung',
            categoryId: 11,
          },
        ]),
      ),
    )
    expect(await countRows('disruptions')).toBe(2)

    const afterSecondTick = await db.selectFrom('disruptions').selectAll().execute()
    const gleisbau = afterSecondTick.find((r) => r.id === first.id)!
    expect(gleisbau.status).toBe('deleted')
    expect(gleisbau.title).toBe('Gleisbauarbeiten')
    const stromstoerung = afterSecondTick.find((r) => r.id !== first.id)!
    expect(stromstoerung.title).toBe('Fahrtbehinderung wegen Stromstörung')
    await backdateLastChangedAt(stromstoerung.id, 3 * DAY_MS)

    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          {
            name: 'R1748-399',
            title: 'Fahrtbehinderung / Verkehrsunfall',
            description: 'Verkehrsunfall',
            categoryId: 12,
          },
        ]),
      ),
    )
    expect(await countRows('disruptions')).toBe(3)

    const finalRows = await db.selectFrom('disruptions').selectAll().execute()
    expect(finalRows.find((r) => r.id === gleisbau.id)!.title).toBe('Gleisbauarbeiten')
    expect(finalRows.find((r) => r.id === stromstoerung.id)!.status).toBe('deleted')
    expect(finalRows.find((r) => r.id === stromstoerung.id)!.title).toBe(
      'Fahrtbehinderung wegen Stromstörung',
    )
    const verkehrsunfall = finalRows.find((r) => r.id !== gleisbau.id && r.id !== stromstoerung.id)!
    expect(verkehrsunfall.title).toBe('Fahrtbehinderung / Verkehrsunfall')

    const refs = await db
      .selectFrom('external_references')
      .select(['entity_id', 'retired_at'])
      .where('external_id', '=', 'R1748-399')
      .execute()
    expect(refs).toHaveLength(3)
    expect(refs.filter((r) => r.retired_at === null)).toHaveLength(1)
    expect(refs.filter((r) => r.retired_at !== null)).toHaveLength(2)
    expect(refs.find((r) => r.retired_at === null)!.entity_id).toBe(verkehrsunfall.id)
  })

  it('does not split a genuine same-category update of the same event', async () => {
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          { name: 'abc-1', title: 'U1: Verspätungen', description: 'wegen technischer Störung' },
        ]),
      ),
    )
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          {
            name: 'abc-1',
            title: 'U1: Verspätungen',
            description: 'Wartezeiten verlängern sich weiter',
          },
        ]),
      ),
    )

    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('external_references')).toBe(1)
    expect(await countRows('disruption_versions')).toBe(2)
    const row = await db.selectFrom('disruptions').select(['description']).executeTakeFirstOrThrow()
    expect(row.description).toBe('Wartezeiten verlängern sich weiter')
  })

  it('keeps grouped ids grouped together (no regression against ADR-0028)', async () => {
    const grouped = buildDisruptionsFeed([
      {
        name: 'R147-0',
        title: 'Gleisbauarbeiten',
        description: 'Ersatzverkehr',
        startOffsetSeconds: 0,
      },
      {
        name: 'R189-0',
        title: 'Gleisbauarbeiten',
        description: 'Ersatzverkehr',
        startOffsetSeconds: 100,
      },
    ])
    await runImport(fetchForFeed(grouped))
    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('external_references')).toBe(2)

    // Unchanged re-import must stay idempotent — the new per-external-id
    // continuity check runs on every "known entry" including multi-member
    // groups, and must not spuriously split a group whose members still
    // genuinely agree.
    await runImport(fetchForFeed(grouped))
    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('external_references')).toBe(2)
  })

  it('does not resurrect an already-ended disruption when its id reappears, even with unchanged category', async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([{ name: 'xyz-9', title: 'Signalstörung' }])))
    const original = await db
      .selectFrom('disruptions')
      .select(['id', 'public_id'])
      .executeTakeFirstOrThrow()
    expect(await countRows('disruptions')).toBe(1)

    // Two accepted misses end it (ADR-0035's two-snapshot rule).
    await runImport(fetchForFeed(buildEmptyDisruptionsFeed()))
    await runImport(fetchForFeed(buildEmptyDisruptionsFeed()))
    const terminated = await db
      .selectFrom('disruptions')
      .select(['status'])
      .where('id', '=', original.id)
      .executeTakeFirstOrThrow()
    expect(terminated.status).toBe('deleted')

    // Same external_id, deliberately the SAME category/title — isolates the
    // hard-fact "previous.status === 'deleted'" branch from the
    // category-change heuristic.
    await runImport(fetchForFeed(buildDisruptionsFeed([{ name: 'xyz-9', title: 'Signalstörung' }])))

    expect(await countRows('disruptions')).toBe(2)
    const rows = await db.selectFrom('disruptions').selectAll().execute()
    const oldRow = rows.find((r) => r.id === original.id)!
    expect(oldRow.status).toBe('deleted')
    const newRow = rows.find((r) => r.id !== original.id)!
    expect(newRow.status).toBe('active')
    expect(newRow.public_id).not.toBe(original.public_id)

    const refs = await db
      .selectFrom('external_references')
      .select(['entity_id', 'retired_at'])
      .where('external_id', '=', 'xyz-9')
      .execute()
    expect(refs).toHaveLength(2)
    expect(refs.find((r) => r.entity_id === original.id)!.retired_at).not.toBeNull()
    expect(refs.find((r) => r.entity_id === newRow.id)!.retired_at).toBeNull()
  })

  it('keeps a retired mapping intact (no history loss) and leaves the old disruption independently resolvable at its own slug', async () => {
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([{ name: 'r-hist-1', title: 'Gleisbauarbeiten', categoryId: 10 }]),
      ),
    )
    const original = await db
      .selectFrom('disruptions')
      .select(['id', 'public_id', 'title', 'description'])
      .executeTakeFirstOrThrow()
    const originalRef = await db
      .selectFrom('external_references')
      .selectAll()
      .where('external_id', '=', 'r-hist-1')
      .executeTakeFirstOrThrow()
    await backdateLastChangedAt(original.id, 3 * DAY_MS)

    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          { name: 'r-hist-1', title: 'Fahrtbehinderung / Verkehrsunfall', categoryId: 11 },
        ]),
      ),
    )

    const retiredRef = await db
      .selectFrom('external_references')
      .selectAll()
      .where('external_id', '=', 'r-hist-1')
      .where('entity_id', '=', original.id)
      .executeTakeFirstOrThrow()
    expect(retiredRef.retired_at).not.toBeNull()
    expect(retiredRef.entity_id).toBe(originalRef.entity_id)
    expect(retiredRef.first_seen_at.getTime()).toBe(originalRef.first_seen_at.getTime())
    expect(retiredRef.grouping_key).toBe(originalRef.grouping_key)

    const app = createApp({ db, logger })
    const res = await app.request(`/v1/disruptions/${original.public_id}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: { title: string; description: string } }
    expect(body.data.title).toBe(original.title)
    expect(body.data.description).toBe(original.description)
  })

  it('keeps the genuinely continuing member on the original disruption even when the OLDEST group member is the one whose id gets reused', async () => {
    // Regression for a subtle interaction with ADR-0028's kill-group split:
    // planGroupSplit picks whichever member is globally OLDEST (by
    // first_seen_at) as the group's "survivor", regardless of which
    // grouping key it now carries. If the continuity check ran only after
    // kill-group (as an earlier version of this fix did), a diverged id
    // that happens to be the oldest member would make kill-group treat the
    // *other*, genuinely continuing member as the one that "no longer
    // belongs" — splitting it off under a brand-new disruption while the
    // diverged content took over the original row and slug. Assessing
    // continuity first (before kill-group ever compares grouping keys) and
    // excluding the diverged entry from that comparison avoids this.
    const grouped = buildDisruptionsFeed([
      {
        name: 'group-old',
        title: 'Gleisbauarbeiten',
        description: 'Ersatzverkehr',
        categoryId: 10,
        startOffsetSeconds: 0,
      },
      {
        name: 'group-new',
        title: 'Gleisbauarbeiten',
        description: 'Ersatzverkehr',
        categoryId: 10,
        startOffsetSeconds: 100,
      },
    ])
    await runImport(fetchForFeed(grouped))
    expect(await countRows('disruptions')).toBe(1)
    const original = await db
      .selectFrom('disruptions')
      .select(['id', 'title'])
      .executeTakeFirstOrThrow()
    await backdateLastChangedAt(original.id, 3 * DAY_MS)

    // "group-old" (the oldest member) reuses its id for an unrelated event;
    // "group-new" keeps reporting the same, genuine, ongoing event.
    const diverged = buildDisruptionsFeed([
      {
        name: 'group-old',
        title: 'Fahrtbehinderung / Verkehrsunfall',
        description: 'Verkehrsunfall',
        categoryId: 12,
        startOffsetSeconds: 0,
      },
      {
        name: 'group-new',
        title: 'Gleisbauarbeiten',
        description: 'Ersatzverkehr',
        categoryId: 10,
        startOffsetSeconds: 100,
      },
    ])
    await runImport(fetchForFeed(diverged))

    // Exactly 2 disruptions — not 3 (the bug would abandon the original row
    // entirely and create two fresh ones: one for each member).
    expect(await countRows('disruptions')).toBe(2)
    const rows = await db.selectFrom('disruptions').selectAll().execute()
    const originalRow = rows.find((r) => r.id === original.id)!
    expect(originalRow.status).toBe('active')
    expect(originalRow.title).toBe('Gleisbauarbeiten')
    const newRow = rows.find((r) => r.id !== original.id)!
    expect(newRow.title).toBe('Fahrtbehinderung / Verkehrsunfall')

    const refs = await db
      .selectFrom('external_references')
      .select(['entity_id', 'external_id', 'retired_at'])
      .execute()
    const groupNewRef = refs.find((r) => r.external_id === 'group-new')!
    expect(groupNewRef.entity_id).toBe(original.id)
    expect(groupNewRef.retired_at).toBeNull()
    const groupOldRefs = refs.filter((r) => r.external_id === 'group-old')
    expect(groupOldRefs).toHaveLength(2)
    expect(groupOldRefs.find((r) => r.retired_at !== null)?.entity_id).toBe(original.id)
    expect(groupOldRefs.find((r) => r.retired_at === null)?.entity_id).toBe(newRow.id)
  })

  it('splits a real-world calibration edge case: a planned-event reroute reusing an id after an unrelated obstruction', async () => {
    // Live-observed case (falschparker-umleitung-ueber-die-linien-2026-09):
    // a "Falschparker" (illegally parked car) obstruction, then 9 days
    // later a "Veranstaltung" (planned event) reroute reusing the same id
    // — a genuinely different disruption category and nature, not a
    // continuation, even though both happen to name the same lines.
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          {
            name: 'falschparker-1',
            title: 'Falschparker',
            description: 'Umleitung über die Linien 42+9',
            categoryId: 20,
          },
        ]),
      ),
    )
    const first = await db.selectFrom('disruptions').select(['id']).executeTakeFirstOrThrow()
    await backdateLastChangedAt(first.id, 9 * DAY_MS)

    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          {
            name: 'falschparker-1',
            title: 'Veranstaltung',
            description: 'Umleitung bis Gersthof über Linien 42 und 9',
            categoryId: 21,
          },
        ]),
      ),
    )

    expect(await countRows('disruptions')).toBe(2)
    const rows = await db.selectFrom('disruptions').selectAll().execute()
    expect(rows.find((r) => r.id === first.id)!.status).toBe('deleted')
    expect(rows.find((r) => r.id !== first.id)!.title).toBe('Veranstaltung')
  })

  it('does not let deliberate identity-divergence replacements trip the deletion guard, even when they exceed its ratio', async () => {
    const tick1 = buildDisruptionsFeed([
      { name: 'keep-1', title: 'U1: Verspätungen', categoryId: 3, startOffsetSeconds: 0 },
      { name: 'keep-2', title: 'U2: Verspätungen', categoryId: 3, startOffsetSeconds: 20_000 },
      { name: 'div-1', title: 'Gleisbauarbeiten', categoryId: 10, startOffsetSeconds: 40_000 },
      { name: 'div-2', title: 'Gleisbauarbeiten', categoryId: 10, startOffsetSeconds: 60_000 },
      { name: 'div-3', title: 'Gleisbauarbeiten', categoryId: 10, startOffsetSeconds: 80_000 },
      { name: 'div-4', title: 'Gleisbauarbeiten', categoryId: 10, startOffsetSeconds: 100_000 },
    ])
    await runImport(fetchForFeed(tick1))
    expect(await countRows('disruptions')).toBe(6)

    const divRows = await db
      .selectFrom('disruptions')
      .select(['id'])
      .where('title', '=', 'Gleisbauarbeiten')
      .execute()
    expect(divRows).toHaveLength(4)
    for (const row of divRows) {
      await backdateLastChangedAt(row.id, 3 * DAY_MS)
    }

    // 4 of the 6 active disruptions (67%) are about to look "missing" this
    // tick — well past the deletion guard's default 50% threshold — but all
    // four are deliberate identity-divergence replacements (their ids
    // reappear with unrelated content), not a broken/incomplete feed, and
    // must not be blocked from terminating.
    const tick2 = buildDisruptionsFeed([
      { name: 'keep-1', title: 'U1: Verspätungen', categoryId: 3, startOffsetSeconds: 0 },
      { name: 'keep-2', title: 'U2: Verspätungen', categoryId: 3, startOffsetSeconds: 20_000 },
      {
        name: 'div-1',
        title: 'Fahrtbehinderung / Verkehrsunfall',
        categoryId: 12,
        startOffsetSeconds: 40_000,
      },
      {
        name: 'div-2',
        title: 'Fahrtbehinderung / Verkehrsunfall',
        categoryId: 12,
        startOffsetSeconds: 60_000,
      },
      {
        name: 'div-3',
        title: 'Fahrtbehinderung / Verkehrsunfall',
        categoryId: 12,
        startOffsetSeconds: 80_000,
      },
      {
        name: 'div-4',
        title: 'Fahrtbehinderung / Verkehrsunfall',
        categoryId: 12,
        startOffsetSeconds: 100_000,
      },
    ])
    const outcome = await runImport(fetchForFeed(tick2))

    expect(outcome).toBe('success')
    expect(await countRows('disruptions')).toBe(10)
    const oldDivRows = await db
      .selectFrom('disruptions')
      .select(['status'])
      .where(
        'id',
        'in',
        divRows.map((r) => r.id),
      )
      .execute()
    expect(oldDivRows.every((r) => r.status === 'deleted')).toBe(true)
    const newDivRows = await db
      .selectFrom('disruptions')
      .select(['status'])
      .where('title', '=', 'Fahrtbehinderung / Verkehrsunfall')
      .execute()
    expect(newDivRows).toHaveLength(4)
    expect(newDivRows.every((r) => r.status === 'active')).toBe(true)
  })

  it('creates one disruption, not one per slot, when many reused slots switch to the same text in one tick (campaign 2026-11-25)', async () => {
    // Live case: WL put "Kein Platz für Gewalt" on ~76 stop displays at
    // once. Every slot had carried an earlier, already-ended notice, so
    // each one diverged on its own — and used to become its own row,
    // leaving the duplicate consolidation with 73 of 110 rows to merge,
    // which its deletion guard (rightly) refused.
    // After every slot's start (the last starts 2026-01-02 20:26): an end
    // before the start would count as unknown (Nachtrag 2026-12-04 zu ADR-0035).
    const pastEnd = new Date(Date.UTC(2026, 0, 3))
    // Eight slots: enough that merging them afterwards would exceed the
    // consolidation guard's absolute and relative thresholds.
    const slots = Array.from({ length: 8 }, (_, i) => `R40${i}0-12${i % 3}`)
    const causes = ['Rettungseinsatz', 'Polizeieinsatz', 'Verkehrsunfall', 'Fahrzeugschaden']
    const filler = { name: 'keep-1', title: 'U1: Verspätungen', startOffsetSeconds: 0 }
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          filler,
          ...slots.map((name, i) => ({
            name,
            title: `Fahrtbehinderung\nwegen ${causes[i % causes.length]}`,
            startOffsetSeconds: 20_000 * (i + 1),
            endAt: pastEnd,
          })),
        ]),
      ),
    )
    expect(await countRows('disruptions')).toBe(9)

    // The earlier notices leave the feed after their own end → concluded.
    await runImport(fetchForFeed(buildDisruptionsFeed([filler])))
    const ended = await db
      .selectFrom('disruptions')
      .select('status')
      .where('title', 'like', 'Fahrtbehinderung%')
      .execute()
    expect(ended.every((r) => r.status === 'deleted')).toBe(true)

    const campaignStart = new Date(Date.UTC(2026, 10, 25, 4, 0))
    const outcome = await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          filler,
          ...slots.map((name) => ({
            name,
            title: 'Kein Platz für\nGewalt',
            description: 'Gemeinsam gegen Gewalt an Frauen',
            startAt: campaignStart,
            relatedLines: [],
          })),
        ]),
      ),
    )

    expect(outcome).toBe('success')
    const campaign = await db
      .selectFrom('disruptions')
      .select(['id', 'status'])
      .where('title', 'like', 'Kein Platz%')
      .execute()
    expect(campaign).toHaveLength(1)
    expect(campaign[0]!.status).toBe('active')
    const refs = await db
      .selectFrom('external_references')
      .select(['external_id', 'entity_id'])
      .where('retired_at', 'is', null)
      .where('external_id', 'in', slots)
      .execute()
    expect(refs).toHaveLength(8)
    expect(refs.every((r) => r.entity_id === campaign[0]!.id)).toBe(true)
    const lastRun = await db
      .selectFrom('import_runs')
      .selectAll()
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow()
    expect(JSON.stringify(lastRun)).not.toContain('Zusammenfuehrung uebersprungen')
  })
})

describe('Wiener Linien disruptions import — deletion guard', () => {
  it('blocks mass-termination when a feed drops far more than the active baseline (broken/incomplete feed)', async () => {
    // 6 entries — just above the deletion guard's absolute-count exemption
    // (isDeletionSafe's default minAbsoluteThreshold of 5), so the ratio
    // check actually applies.
    const entries = Array.from({ length: 6 }, (_, i) => ({
      name: `entry-${i}`,
      title: `Störung ${i}`,
    }))
    await runImport(fetchForFeed(buildDisruptionsFeed(entries)))
    expect(await countRows('disruptions')).toBe(6)

    const outcome = await runImport(fetchForFeed(buildEmptyDisruptionsFeed()))

    expect(outcome).toBe('stale')
    const activeCount = await db
      .selectFrom('disruptions')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .where('status', '=', 'active')
      .executeTakeFirst()
    // None terminated — the guard blocked the whole batch.
    expect(Number(activeCount?.count ?? 0)).toBe(6)
  })
})

// A cron gap: imports did not run for a while, so the next feed rightly
// lacks everything that regularly ended in the meantime. Those entries carry
// their own passed resume/end time and must end normally instead of reading
// as a broken feed (domain/expected-expiry.ts, ADR-0022 Nachtrag 2026-09-27).
describe('Wiener Linien disruptions import — deletion guard and expected expiry (cron gap)', () => {
  const HOUR_MS = 60 * 60 * 1000

  function spec(i: number, times: { endAt?: Date; resumeAt?: Date } = {}) {
    return {
      name: `entry-${i}`,
      title: `Störung ${i}`,
      startOffsetSeconds: i * 10_000,
      ...times,
    }
  }

  async function statusOf(names: string[]): Promise<string[]> {
    const rows = await db
      .selectFrom('disruptions')
      .innerJoin('external_references', 'external_references.entity_id', 'disruptions.id')
      .select(['disruptions.status'])
      .where('external_references.entity_type', '=', 'disruption')
      .where('external_references.external_id', 'in', names)
      .execute()
    return rows.map((r) => r.status)
  }

  async function sourceStatus() {
    return db
      .selectFrom('source_status')
      .selectAll()
      .where('source', '=', 'wl_traffic')
      .executeTakeFirstOrThrow()
  }

  /** 12 entries whose resume/end time lies (by now) in the past, 8 still current. */
  function catchUpBaseline() {
    const past = new Date(Date.now() - 2 * HOUR_MS)
    const future = new Date(Date.now() + 2 * 24 * HOUR_MS)
    const expired = Array.from({ length: 12 }, (_, i) =>
      spec(i, i % 2 === 0 ? { resumeAt: past } : { endAt: past }),
    )
    const current = Array.from({ length: 8 }, (_, i) =>
      spec(100 + i, i % 2 === 0 ? {} : { endAt: future, resumeAt: future }),
    )
    return { expired, current }
  }

  it('ends regularly expired entries on a catch-up import without tripping the guard', async () => {
    const { expired, current } = catchUpBaseline()
    await runImport(fetchForFeed(buildDisruptionsFeed([...expired, ...current])))
    expect(await statusOf([...expired, ...current].map((e) => e.name))).toHaveLength(20)

    // Several cron intervals later: the feed only still lists the 8 current
    // ones — 12 of 20 (60%) missing would have blocked before.
    const outcome = await runImport(fetchForFeed(buildDisruptionsFeed(current)))

    expect(outcome).toBe('success')
    expect(await statusOf(expired.map((e) => e.name))).toEqual(Array(12).fill('deleted'))
    expect(await statusOf(current.map((e) => e.name))).toEqual(Array(8).fill('active'))
    expect((await sourceStatus()).status).toBe('ok')

    // Terminated through the normal path — a status:'deleted' version each.
    const deletedVersions = await db
      .selectFrom('disruption_versions')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .where('status', '=', 'deleted')
      .executeTakeFirst()
    expect(Number(deletedVersions?.count ?? 0)).toBe(12)
  })

  it('still blocks a genuinely incomplete feed when nothing has regularly ended', async () => {
    const entries = Array.from({ length: 20 }, (_, i) => spec(i))
    await runImport(fetchForFeed(buildDisruptionsFeed(entries)))

    const outcome = await runImport(fetchForFeed(buildDisruptionsFeed(entries.slice(0, 5))))

    expect(outcome).toBe('stale')
    expect(await statusOf(entries.map((e) => e.name))).toEqual(Array(20).fill('active'))
    const status = await sourceStatus()
    expect(status.status).toBe('stale')
    expect(status.message).toContain('15 von 20')
  })

  // The denominator proof: 12 safe expiries + 6 of the remaining 8 missing.
  // Against all 20 that is 30% and would pass; against the 8 the feed still
  // had to confirm it is 75% and must block.
  it('does not let regular expiries dilute the guard for a broken feed at the same time', async () => {
    const { expired, current } = catchUpBaseline()
    await runImport(fetchForFeed(buildDisruptionsFeed([...expired, ...current])))

    const outcome = await runImport(fetchForFeed(buildDisruptionsFeed(current.slice(0, 2))))

    expect(outcome).toBe('stale')
    expect(await statusOf(expired.map((e) => e.name))).toEqual(Array(12).fill('deleted'))
    expect(await statusOf(current.map((e) => e.name))).toEqual(Array(8).fill('active'))
    const status = await sourceStatus()
    expect(status.message).toContain('6 von 8')
    expect(status.message).toContain('regulaer abgelaufen: 12')
  })

  it("never treats an elevator notice's passed repair slot as a regular end", async () => {
    const past = new Date(Date.now() - 2 * HOUR_MS)
    const elevators = Array.from({ length: 6 }, (_, i) => ({
      ...spec(i, { endAt: past }),
      title: `Aufzug ${i} außer Betrieb`,
      categoryId: 1,
    }))
    await runImport(fetchForFeed(buildDisruptionsFeed(elevators)))

    const outcome = await runImport(fetchForFeed(buildEmptyDisruptionsFeed()))

    expect(outcome).toBe('stale')
    expect(await statusOf(elevators.map((e) => e.name))).toEqual(Array(6).fill('active'))
  })
})

// ADR-0035: every member's own unaggregated state, two-snapshot negative
// knowledge, pre-tick guard judgement, freshness and the read-side lifecycle.
describe('Wiener Linien disruptions import — member lifecycle (ADR-0035)', () => {
  const HOUR_MS = 60 * 60 * 1000
  /** Feed times carry whole seconds only. */
  const at = (offsetMs: number) => new Date(Math.floor((Date.now() + offsetMs) / 1000) * 1000)

  /** Two feed entries that group into one disruption (same title/category, starts 60 s apart). */
  function pair(
    key: string,
    a: Partial<DisruptionEntrySpec> = {},
    b: Partial<DisruptionEntrySpec> = {},
  ) {
    const base = {
      title: `Gruppe ${key}`,
      startOffsetSeconds: Number(key.replace(/\D/g, '') || 0) * 100_000,
    }
    return [
      { ...base, name: `${key}-a`, ...a },
      { ...base, name: `${key}-b`, startOffsetSeconds: base.startOffsetSeconds + 60, ...b },
    ]
  }

  function single(name: string, index: number, times: Partial<DisruptionEntrySpec> = {}) {
    return {
      name,
      title: `Einzel ${name}`,
      startOffsetSeconds: 5_000_000 + index * 10_000,
      ...times,
    }
  }

  async function memberState(externalId: string) {
    return db
      .selectFrom('external_references as ref')
      .leftJoin('disruption_member_state as ms', 'ms.external_reference_id', 'ref.id')
      .select([
        'ref.entity_id',
        'ref.last_seen_at',
        'ref.retired_at',
        'ms.external_reference_id as state_id',
        'ms.start_time',
        'ms.end_time',
        'ms.resume_time',
        'ms.is_present',
        'ms.missing_since_at',
      ])
      .where('ref.external_id', '=', externalId)
      .where('ref.retired_at', 'is', null)
      .executeTakeFirstOrThrow()
  }

  async function disruptionOf(externalId: string) {
    const { entity_id } = await memberState(externalId)
    return db
      .selectFrom('disruptions')
      .select(['id', 'public_id', 'status', 'end_time', 'resume_time', 'last_changed_at'])
      .where('id', '=', entity_id)
      .executeTakeFirstOrThrow()
  }

  async function apiDisruption(publicId: string) {
    const res = await createApp({ db, logger }).request(`/v1/disruptions/${publicId}`)
    expect(res.status).toBe(200)
    return ((await res.json()) as { data: Record<string, unknown> }).data as {
      last_seen_at: string | null
      last_changed_at: string
      effective_end_time: string | null
      end_time: string | null
      resume_time: string | null
    }
  }

  it("stores every member's own unaggregated times and one observation instant per tick", async () => {
    const t23 = at(5 * HOUR_MS)
    await runImport(fetchForFeed(buildDisruptionsFeed(pair('g1', { endAt: t23 }, {}))))

    const a = await memberState('g1-a')
    const b = await memberState('g1-b')
    expect(a.entity_id).toBe(b.entity_id)
    expect(a.end_time).toEqual(t23)
    expect(b.end_time).toBeNull()
    expect(b.resume_time).toBeNull()
    // Same tick, same instant — not a timestamp drifting across the batch.
    expect(a.last_seen_at).toEqual(b.last_seen_at)

    // The public row keeps its aggregated display times …
    const disruption = await disruptionOf('g1-a')
    expect(disruption.end_time).toEqual(t23)
    // … but "23:00 + unknown" is not a lifecycle end.
    const api = await apiDisruption(disruption.public_id)
    expect(api.end_time).toBe(t23.toISOString())
    expect(api.effective_end_time).toBeNull()
    expect(api.last_seen_at).toBe(a.last_seen_at.toISOString())
  })

  it('needs two consecutive accepted snapshots before a missing member stops counting, and resets on reappearance', async () => {
    const future = at(5 * HOUR_MS)
    const [a, b] = pair('g2', {}, { resumeAt: future })

    await runImport(fetchForFeed(buildDisruptionsFeed([a!, b!])))
    const { public_id } = await disruptionOf('g2-a')
    expect((await apiDisruption(public_id)).effective_end_time).toBeNull()

    // First accepted miss: pending, still counts (effective end stays unknown).
    expect(await runImport(fetchForFeed(buildDisruptionsFeed([b!])))).toBe('success')
    const pending = await memberState('g2-a')
    expect(pending.is_present).toBe(true)
    expect(pending.missing_since_at).not.toBeNull()
    expect((await apiDisruption(public_id)).effective_end_time).toBeNull()

    // Second accepted miss: absent, no longer part of the current event.
    expect(await runImport(fetchForFeed(buildDisruptionsFeed([b!])))).toBe('success')
    const absent = await memberState('g2-a')
    expect(absent.is_present).toBe(false)
    expect(absent.missing_since_at).toEqual(pending.missing_since_at)
    expect((await apiDisruption(public_id)).effective_end_time).toBe(future.toISOString())

    // Reappearing resets it at once.
    await runImport(fetchForFeed(buildDisruptionsFeed([a!, b!])))
    const back = await memberState('g2-a')
    expect(back.is_present).toBe(true)
    expect(back.missing_since_at).toBeNull()
    expect((await apiDisruption(public_id)).effective_end_time).toBeNull()
  })

  it('never persists a missing member as gone from a guard-blocked snapshot', async () => {
    const [a, b] = pair('g3')
    const others = Array.from({ length: 6 }, (_, i) => single(`c${i}`, i))
    await runImport(fetchForFeed(buildDisruptionsFeed([a!, b!, ...others])))

    expect(await runImport(fetchForFeed(buildDisruptionsFeed([b!, ...others])))).toBe('success')
    const pending = await memberState('g3-a')
    expect(pending.missing_since_at).not.toBeNull()
    const bBefore = await memberState('g3-b')

    // 6 of 7 disruptions missing: blocked. Neither advances A nor starts
    // anything for the missing singles — only B's sighting is taken over.
    expect(await runImport(fetchForFeed(buildDisruptionsFeed([b!])))).toBe('stale')
    const stillPending = await memberState('g3-a')
    expect(stillPending.is_present).toBe(true)
    expect(stillPending.missing_since_at).toEqual(pending.missing_since_at)
    expect((await memberState('c0')).missing_since_at).toBeNull()
    expect((await memberState('g3-b')).last_seen_at.getTime()).toBeGreaterThan(
      bBefore.last_seen_at.getTime(),
    )

    // The next accepted snapshot is the second accepted miss.
    expect(await runImport(fetchForFeed(buildDisruptionsFeed([b!, ...others])))).toBe('success')
    expect((await memberState('g3-a')).is_present).toBe(false)
  })

  it('lets a vanished group go present → pending → absent, and only then ends it', async () => {
    const [a, b] = pair('g4')
    const others = Array.from({ length: 3 }, (_, i) => single(`d${i}`, i))
    await runImport(fetchForFeed(buildDisruptionsFeed([a!, b!, ...others])))

    expect(await runImport(fetchForFeed(buildDisruptionsFeed(others)))).toBe('success')
    expect((await disruptionOf('g4-a')).status).toBe('active')
    expect((await memberState('g4-a')).missing_since_at).not.toBeNull()
    expect((await memberState('g4-b')).missing_since_at).not.toBeNull()

    expect(await runImport(fetchForFeed(buildDisruptionsFeed(others)))).toBe('success')
    expect((await disruptionOf('g4-a')).status).toBe('deleted')
    expect((await memberState('g4-a')).is_present).toBe(false)
  })

  // The guard must be judged on the pre-tick state only: advancing presence
  // first would turn the pending B members absent, make every group
  // expected-expired through its A member and wave a broken feed through.
  it('judges the guard on the pre-tick member state, never on this tick’s new missing state', async () => {
    const past = at(-2 * HOUR_MS)
    const groups = Array.from({ length: 6 }, (_, i) => pair(`x${i + 1}`, { endAt: past }, {}))
    const singles = Array.from({ length: 4 }, (_, i) => single(`s${i}`, i))
    await runImport(fetchForFeed(buildDisruptionsFeed([...groups.flat(), ...singles])))

    // Only the A members stay: every B member becomes pending.
    const onlyA = groups.map((g) => g[0]!)
    expect(await runImport(fetchForFeed(buildDisruptionsFeed([...onlyA, ...singles])))).toBe(
      'success',
    )
    expect((await memberState('x1-b')).missing_since_at).not.toBeNull()

    // All six groups vanish: pre-tick each still has a pending B of unknown
    // end → guarded, 6 of 10 missing → blocked.
    expect(await runImport(fetchForFeed(buildDisruptionsFeed(singles)))).toBe('stale')
    for (let i = 1; i <= 6; i++) {
      expect((await disruptionOf(`x${i}-a`)).status).toBe('active')
      const b = await memberState(`x${i}-b`)
      expect(b.is_present).toBe(true)
    }
  })

  it('cron gap: ends groups whose every member has safely ended, without a false guard block', async () => {
    const past = at(-2 * HOUR_MS)
    const ended = Array.from({ length: 6 }, (_, i) =>
      pair(`e${i + 1}`, { endAt: past }, { resumeAt: past }),
    )
    const singles = Array.from({ length: 2 }, (_, i) => single(`p${i}`, i))
    await runImport(fetchForFeed(buildDisruptionsFeed([...ended.flat(), ...singles])))

    expect(await runImport(fetchForFeed(buildDisruptionsFeed(singles)))).toBe('success')
    for (let i = 1; i <= 6; i++) {
      expect((await disruptionOf(`e${i}-a`)).status).toBe('deleted')
    }
  })

  it('cron gap: keeps the guard active while a missing group has one member of unknown end', async () => {
    const past = at(-2 * HOUR_MS)
    const ended = Array.from({ length: 6 }, (_, i) =>
      pair(`f${i + 1}`, { endAt: past }, { resumeAt: past }),
    )
    const unknown = Array.from({ length: 6 }, (_, i) => pair(`u${i + 1}`, { endAt: past }, {}))
    const singles = Array.from({ length: 2 }, (_, i) => single(`q${i}`, i))
    await runImport(
      fetchForFeed(buildDisruptionsFeed([...ended.flat(), ...unknown.flat(), ...singles])),
    )

    expect(await runImport(fetchForFeed(buildDisruptionsFeed(singles)))).toBe('stale')
    for (let i = 1; i <= 6; i++) {
      expect((await disruptionOf(`f${i}-a`)).status).toBe('deleted')
      expect((await disruptionOf(`u${i}-a`)).status).toBe('active')
    }
  })

  it('keeps last_changed_at old while last_seen_at follows every tick for an unchanged disruption', async () => {
    const feed = buildDisruptionsFeed([single('fresh', 0)])
    await runImport(fetchForFeed(feed))
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * HOUR_MS)
    const { id } = await disruptionOf('fresh')
    await db
      .updateTable('disruptions')
      .set({ last_changed_at: tenDaysAgo })
      .where('id', '=', id)
      .execute()

    for (let tick = 0; tick < 3; tick++) {
      await runImport(fetchForFeed(feed))
    }

    const row = await disruptionOf('fresh')
    expect(row.last_changed_at).toEqual(tenDaysAgo)
    const api = await apiDisruption(row.public_id)
    expect(api.last_changed_at).toBe(tenDaysAgo.toISOString())
    expect(Date.now() - Date.parse(api.last_seen_at!)).toBeLessThan(60_000)
  })

  it('ADR-0037: a category change alone is no identity break, whatever the aggregated times say', async () => {
    const past = at(-2 * HOUR_MS)
    const future = at(5 * HOUR_MS)
    // Aggregated: end_time = A's past end.
    const [a, b] = pair('r1', { endAt: past }, { resumeAt: future })
    await runImport(fetchForFeed(buildDisruptionsFeed([a!, b!])))

    // B changes category, same text, continuously delivered.
    await runImport(fetchForFeed(buildDisruptionsFeed([a!, { ...b!, categoryId: 11 }])))

    const bRefs = await db
      .selectFrom('external_references')
      .select(['retired_at'])
      .where('external_id', '=', 'r1-b')
      .execute()
    // Not an identity break (no retired mapping) — B's changed grouping key
    // only moves it out of the group (ADR-0028 kill-group, a repoint).
    expect(bRefs).toHaveLength(1)
    expect(bRefs[0]!.retired_at).toBeNull()
    expect((await memberState('r1-b')).entity_id).not.toBe((await memberState('r1-a')).entity_id)
  })

  it('ADR-0037: a passed own end time is no split while the slot keeps being delivered', async () => {
    // Replaces the former ADR-0024 rule "category change after the member's
    // own end ⇒ new event": provider end times get extended or corrected,
    // and a slot that is still in every accepted snapshot is not concluded.
    const past = at(-2 * HOUR_MS)
    await runImport(fetchForFeed(buildDisruptionsFeed([single('r2', 0, { endAt: past })])))

    await runImport(
      fetchForFeed(buildDisruptionsFeed([single('r2', 0, { endAt: past, categoryId: 11 })])),
    )

    const refs = await db
      .selectFrom('external_references')
      .select(['retired_at'])
      .where('external_id', '=', 'r2')
      .execute()
    expect(refs).toHaveLength(1)
    expect(refs[0]!.retired_at).toBeNull()
  })

  it('ADR-0037: a slot whose text stays the same while its lines switch to a disjoint set is a new event', async () => {
    // The line set must count as content, or the
    // "disjoint lines ⇒ different event" rule never runs.
    const entry = { ...single('r3', 0), description: 'Züge halten', relatedLines: ['25'] }
    await runImport(fetchForFeed(buildDisruptionsFeed([entry])))
    const before = await disruptionOf('r3')

    await runImport(fetchForFeed(buildDisruptionsFeed([{ ...entry, relatedLines: ['71'] }])))

    const refs = await db
      .selectFrom('external_references')
      .select(['entity_id', 'retired_at'])
      .where('external_id', '=', 'r3')
      .orderBy('id')
      .execute()
    expect(refs).toHaveLength(2)
    expect(Number(refs[0]!.entity_id)).toBe(Number(before.id))
    expect(refs[0]!.retired_at).not.toBeNull()
    expect(refs[1]!.retired_at).toBeNull()
    const after = await disruptionOf('r3')
    expect(Number(after.id)).not.toBe(Number(before.id))
    expect(after.public_id).not.toBe(before.public_id)
    // The old event keeps its own history: the original version plus the
    // termination snapshot, both with its own text — nothing of line 71.
    const oldVersions = await db
      .selectFrom('disruption_versions')
      .select(['version_no', 'status', 'title'])
      .where('disruption_id', '=', before.id)
      .orderBy('version_no')
      .execute()
    expect(oldVersions).toEqual([
      { version_no: 1, status: 'active', title: entry.title },
      { version_no: 2, status: 'deleted', title: entry.title },
    ])
    const oldLines = await db
      .selectFrom('disruption_impacts as i')
      .innerJoin('lines as l', 'l.id', 'i.line_id')
      .select('l.name')
      .where('i.disruption_id', '=', before.id)
      .execute()
    expect(oldLines.map((l) => l.name)).not.toContain('71')
  })

  it('keeps the read-side lifecycle of a completely retired old event and of pre-ADR-0035 data', async () => {
    const end = at(5 * HOUR_MS)
    await runImport(fetchForFeed(buildDisruptionsFeed([single('old', 0, { endAt: end })])))
    const original = await disruptionOf('old')
    await runImport(fetchForFeed(buildEmptyDisruptionsFeed()))
    await runImport(fetchForFeed(buildEmptyDisruptionsFeed()))
    // Reappears → ADR-0024: a fresh disruption, the old reference retired.
    await runImport(fetchForFeed(buildDisruptionsFeed([single('old', 0, { endAt: end })])))
    expect((await disruptionOf('old')).id).not.toBe(original.id)

    const archived = await apiDisruption(original.public_id)
    expect(archived.last_seen_at).not.toBeNull()
    expect(archived.effective_end_time).toBe(end.toISOString())

    // Pre-ADR-0035 data: no member state at all.
    await sql`DELETE FROM disruption_member_state`.execute(db)
    const current = await disruptionOf('old')
    const legacy = await apiDisruption(current.public_id)
    expect(legacy.last_seen_at).not.toBeNull()
    expect(legacy.effective_end_time).toBeNull()
  })

  it('computes effective_end_time in SQL exactly like the TypeScript domain rule', async () => {
    const t22 = at(-3 * HOUR_MS)
    const t23 = at(-2 * HOUR_MS)
    const specs = [
      single('pa', 0, { endAt: t22, resumeAt: t23 }),
      single('pb', 1, { endAt: t23, resumeAt: t22 }),
      single('pc', 2, { endAt: t22 }),
      single('pd', 3),
      { ...single('pe', 4, { endAt: t22 }), title: 'Aufzug außer Betrieb', categoryId: 1 },
      ...pair('pf', { endAt: t23 }, {}),
      ...pair('pg', { endAt: t22 }, { resumeAt: t23 }),
      // resume not after start is no forecast (real: "Aktuelle Wetterlage", start = resume)
      single('ph', 5, { startAt: t22, resumeAt: t22 }),
      single('pi', 6, { startAt: t23, endAt: t23, resumeAt: t22 }),
      // end before start: the feed contradicts itself (real: „Demonstration“ 22.10.)
      single('pj', 7, { startAt: t23, endAt: t22 }),
    ]
    await runImport(fetchForFeed(buildDisruptionsFeed(specs)))

    const expected: Record<string, string | null> = {
      pa: t23.toISOString(),
      pb: t22.toISOString(),
      pc: t22.toISOString(),
      pd: null,
      pe: null,
      'pf-a': null,
      'pg-a': t23.toISOString(),
      ph: null,
      pi: t23.toISOString(),
      pj: null,
    }
    for (const [externalId, want] of Object.entries(expected)) {
      const disruption = await db
        .selectFrom('disruptions')
        .select(['id', 'public_id', 'kind'])
        .where('id', '=', (await memberState(externalId)).entity_id)
        .executeTakeFirstOrThrow()
      const members = await db
        .selectFrom('external_references as ref')
        .leftJoin('disruption_member_state as ms', 'ms.external_reference_id', 'ref.id')
        .select([
          'ms.external_reference_id as state_id',
          'ms.start_time',
          'ms.end_time',
          'ms.resume_time',
          'ms.is_present',
          'ms.missing_since_at',
        ])
        .where('ref.entity_id', '=', disruption.id)
        .where('ref.retired_at', 'is', null)
        .execute()
      const tsEnd = effectiveGroupEnd(
        disruption.kind,
        members.map((m) =>
          m.state_id === null
            ? null
            : {
                startTime: m.start_time,
                endTime: m.end_time,
                resumeTime: m.resume_time,
                isPresent: m.is_present ?? true,
                missingSinceAt: m.missing_since_at,
              },
        ),
      )
      const api = await apiDisruption(disruption.public_id)
      expect(api.effective_end_time, externalId).toBe(want)
      if (externalId === 'pj') expect(api.end_time).toBeNull()
      expect(tsEnd?.toISOString() ?? null, externalId).toBe(want)
    }
  })

  // Nachtrag 2026-12-04 zu ADR-0035: WL-Testmeldungen werden nicht angelegt.
  it('does not import Wiener Linien test messages', async () => {
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          { ...single('t1', 0), title: '72: Dies ist eine Testmeldung' },
          { ...single('t2', 1), title: 'E4: Testfall' },
          single('real', 2),
        ]),
      ),
    )
    const rows = await db.selectFrom('disruptions').select('title').execute()
    expect(rows.map((r) => r.title)).toEqual(['Einzel real'])
  })

  it('filters by lifecycle before paginating, including rows still active in the database', async () => {
    const past = at(-2 * HOUR_MS)
    const endedSpecs = Array.from({ length: 25 }, (_, i) => single(`le${i}`, i, { endAt: past }))
    const currentSpecs = Array.from({ length: 3 }, (_, i) => single(`lc${i}`, 100 + i))
    await runImport(fetchForFeed(buildDisruptionsFeed([...endedSpecs, ...currentSpecs])))
    // Last seen before the end: effectively ended, the next import has not
    // yet marked them deleted.
    await db
      .updateTable('external_references')
      .set({ last_seen_at: new Date(past.getTime() - HOUR_MS) })
      .where('external_id', 'like', 'le%')
      .execute()

    const app = createApp({ db, logger })
    const get = async (query: string) => {
      const res = await app.request(`/v1/disruptions?${query}`)
      expect(res.status).toBe(200)
      return (await res.json()) as {
        data: Array<{ id: string; status: string }>
        meta: { pagination: { total_items: number } }
      }
    }

    const endedPage2 = await get('lifecycle=ended&per_page=20&page=2')
    expect(endedPage2.meta.pagination.total_items).toBe(25)
    expect(endedPage2.data).toHaveLength(5)
    expect(endedPage2.data.every((d) => d.status === 'active')).toBe(true)

    const current = await get('lifecycle=current&per_page=100')
    expect(current.meta.pagination.total_items).toBe(3)

    // A sighting after the end makes it current again.
    await db
      .updateTable('external_references')
      .set({ last_seen_at: new Date() })
      .where('external_id', '=', 'le0')
      .execute()
    expect((await get('lifecycle=ended&per_page=100')).meta.pagination.total_items).toBe(24)
    expect((await get('lifecycle=current&per_page=100')).meta.pagination.total_items).toBe(4)

    // Deleted rows only with status=all.
    const { id } = await disruptionOf('le1')
    await db.updateTable('disruptions').set({ status: 'deleted' }).where('id', '=', id).execute()
    expect((await get('lifecycle=ended&per_page=100')).meta.pagination.total_items).toBe(23)
    expect((await get('status=all&lifecycle=ended&per_page=100')).meta.pagination.total_items).toBe(
      24,
    )
  })

  it('filters by display state (active/planned/ended, any combination) before paginating', async () => {
    const past = at(-2 * HOUR_MS)
    const future = at(48 * HOUR_MS)
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          ...Array.from({ length: 3 }, (_, i) => single(`se${i}`, i, { endAt: past })),
          ...Array.from({ length: 2 }, (_, i) => single(`sa${i}`, 10 + i)),
          ...Array.from({ length: 4 }, (_, i) => single(`sp${i}`, 20 + i)),
          { ...single('sl0', 30), title: 'Aufzug außer Betrieb', categoryId: 1 },
          single('sd0', 40),
        ]),
      ),
    )
    // Ended: last seen before the end, the next import has not deleted them yet.
    await db
      .updateTable('external_references')
      .set({ last_seen_at: new Date(past.getTime() - HOUR_MS) })
      .where('external_id', 'like', 'se%')
      .execute()
    const idsOf = async (names: string[]) =>
      Promise.all(names.map(async (name) => (await disruptionOf(name)).id))
    // Planned: start still ahead. The elevator's start is its next repair
    // slot — never "planned". A deleted row with a future start is ended.
    const futureStart = await idsOf(['sp0', 'sp1', 'sp2', 'sp3', 'sl0', 'sd0'])
    await db
      .updateTable('disruptions')
      .set({ start_time: future })
      .where('id', 'in', futureStart)
      .execute()
    const [deletedId] = await idsOf(['sd0'])
    await db
      .updateTable('disruptions')
      .set({ status: 'deleted', deleted_at: new Date() })
      .where('id', '=', deletedId!)
      .execute()

    const app = createApp({ db, logger })
    const get = async (query: string) => {
      const perPage = query.includes('per_page=') ? '' : 'per_page=100&'
      const res = await app.request(`/v1/disruptions?status=all&${perPage}${query}`)
      expect(res.status).toBe(200)
      return (await res.json()) as {
        data: Array<{ id: string; title: string; start_time: string | null }>
        meta: { pagination: { total_items: number } }
      }
    }
    const total = async (lifecycle: string) =>
      (await get(`lifecycle=${lifecycle}`)).meta.pagination.total_items

    // active: 2 plain + the elevator; planned: 4; ended: 3 + the deleted one.
    expect(await total('active')).toBe(3)
    expect(await total('planned')).toBe(4)
    expect(await total('ended')).toBe(4)
    expect(await total('active,planned')).toBe(7)
    expect(await total('current')).toBe(7)
    expect(await total('active,ended')).toBe(7)
    expect(await total('planned,ended')).toBe(8)
    expect(await total('active,planned,ended')).toBe(11)
    expect((await get('')).meta.pagination.total_items).toBe(11)

    const planned = await get('lifecycle=planned')
    expect(
      planned.data.every((d) => d.start_time !== null && Date.parse(d.start_time) > Date.now()),
    ).toBe(true)
    expect(planned.data.map((d) => d.title)).not.toContain('Aufzug außer Betrieb')

    // Pagination and total_items follow the filter, not the page.
    const page2 = await get('lifecycle=planned&per_page=3&page=2')
    expect(page2.meta.pagination.total_items).toBe(4)
    expect(page2.data).toHaveLength(1)

    // `to` is an independent start_time bound: with to=now nothing planned is left.
    expect(
      (await get(`lifecycle=planned&to=${encodeURIComponent(new Date().toISOString())}`)).meta
        .pagination.total_items,
    ).toBe(0)
  })
})

describe('Wiener Linien disruptions import — feed failure handling', () => {
  it('marks the source stale (not error) when the feed fails to fetch, leaving existing data untouched', async () => {
    await runImport(
      fetchForFeed(buildDisruptionsFeed([{ name: 'abc-1', title: 'U1: Verspätungen' }])),
    )

    const failingFetch = fakeFetch({
      [config.WL_DISRUPTIONS_FEED_URL]: () => {
        throw new Error('ECONNRESET')
      },
    })
    const outcome = await runImport(failingFetch)

    expect(outcome).toBe('stale')
    expect(await countRows('disruptions')).toBe(1)

    const status = await db
      .selectFrom('source_status')
      .selectAll()
      .where('source', '=', 'wl_traffic')
      .executeTakeFirstOrThrow()
    expect(status.status).toBe('stale')
  })

  it('marks the source stale when the feed fails structural validation', async () => {
    const outcome = await runImport(fetchForFeed({ data: { trafficInfoCategoryGroups: [] } }))

    expect(outcome).toBe('stale')
    expect(await countRows('disruptions')).toBe(0)
  })
})

describe('Wiener Linien disruptions import — API contract', () => {
  it('list responses omit `updates`, detail responses include it', async () => {
    const v1 = buildDisruptionsFeed([
      { name: 'abc-1', title: 'U1: Verspätungen', description: 'Erste Beschreibung' },
    ])
    const v2 = buildDisruptionsFeed([
      { name: 'abc-1', title: 'U1: Verspätungen', description: 'Zweite Beschreibung' },
    ])
    await runImport(fetchForFeed(v1))
    await runImport(fetchForFeed(v2))

    const app = createApp({ db, logger })

    const listRes = await app.request('/v1/disruptions')
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as {
      data: Array<Record<string, unknown> & { id: string }>
      meta: { pagination: Record<string, number> }
    }
    expect(listBody.data).toHaveLength(1)
    expect(listBody.data[0]).not.toHaveProperty('updates')
    expect(listBody.meta.pagination).toMatchObject({ page: 1, total_items: 1 })

    // Both accepted time formats reach the query untouched (a plain date
    // is what the frontend's archive filter sends); anything else is a
    // documented 400 rather than a silently different query.
    for (const value of ['2000-01-01', '2000-01-01T00:00:00Z', '2000-01-01T00:00:00+02:00']) {
      const res = await app.request(`/v1/disruptions?from=${encodeURIComponent(value)}`)
      expect(res.status).toBe(200)
      expect(((await res.json()) as { data: unknown[] }).data).toHaveLength(1)
    }
    const rejected = await app.request('/v1/disruptions?from=2026')
    expect(rejected.status).toBe(400)
    expect(await rejected.json()).toMatchObject({ error: { code: 'invalid_query' } })

    // A well-formed line filter that matches nothing still filters.
    const filtered = await app.request('/v1/disruptions?line_ids=999999')
    expect(filtered.status).toBe(200)
    expect(((await filtered.json()) as { data: unknown[] }).data).toHaveLength(0)

    const slug = listBody.data[0]!.id
    const detailRes = await app.request(`/v1/disruptions/${slug}`)
    expect(detailRes.status).toBe(200)
    const detailBody = (await detailRes.json()) as { data: { updates: unknown[] } }
    expect(detailBody.data.updates).toHaveLength(1)
  })

  it('exposes description_changed_at only for a real text change, not for a time-only version', async () => {
    const original = buildDisruptionsFeed([
      { name: 'abc-1', title: 'U1: Verspätungen', description: 'Erste Beschreibung' },
    ])
    await runImport(fetchForFeed(original))

    // The end/resume times are part of the content hash, so a pure time
    // refresh writes a new version (and bumps last_changed_at) with the very
    // same text — simulated directly, since the feed fixture has no end time.
    // The trailing whitespace must not count as a text change either.
    await sql`
      INSERT INTO disruption_versions
        (disruption_id, version_no, content_hash, title, description, description_html, status,
         start_time, end_time, resume_time)
      SELECT disruption_id, 2, 'time-only-refresh', title, description || E'\n ', description_html,
             status, start_time, now(), now()
      FROM disruption_versions
      WHERE version_no = 1
    `.execute(db)

    const app = createApp({ db, logger })
    type Body = { data: Array<{ id: string; description_changed_at: string | null }> }
    type DetailBody = { data: { description_changed_at: string | null } }

    const unchanged = (await (await app.request('/v1/disruptions')).json()) as Body
    expect(unchanged.data[0]!.description_changed_at).toBeNull()
    const slug = unchanged.data[0]!.id
    const unchangedDetail = (await (
      await app.request(`/v1/disruptions/${slug}`)
    ).json()) as DetailBody
    expect(unchangedDetail.data.description_changed_at).toBeNull()

    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          { name: 'abc-1', title: 'U1: Verspätungen', description: 'Zweite Beschreibung' },
        ]),
      ),
    )

    const changed = (await (await app.request('/v1/disruptions')).json()) as Body
    expect(changed.data[0]!.description_changed_at).toEqual(expect.any(String))
    const changedDetail = (await (
      await app.request(`/v1/disruptions/${slug}`)
    ).json()) as DetailBody
    expect(changedDetail.data.description_changed_at).toBe(changed.data[0]!.description_changed_at)
  })

  it("does not treat a swapped &nbsp; as a text change (matches the frontend's \\s normalization)", async () => {
    const original = buildDisruptionsFeed([
      { name: 'abc-1', title: 'U1: Verspätungen', description: 'Erste Beschreibung' },
    ])
    await runImport(fetchForFeed(original))

    // A feed rewriting an ordinary space as a non-breaking space (U+00A0,
    // decoded from `&nbsp;`) is a whitespace-only change. The frontend's
    // `normalize()` (disruptionEntries.ts) uses JS's `\s`, which matches
    // U+00A0; the read-repository's Postgres-side normalization must too, or
    // the two compare unequal and recreate the false "Update" label this
    // field exists to prevent.
    await sql`
      INSERT INTO disruption_versions
        (disruption_id, version_no, content_hash, title, description, description_html, status,
         start_time, end_time, resume_time)
      SELECT disruption_id, 2, 'nbsp-only-refresh',
             title, replace(description, ' ', E'\\u00a0'), description_html,
             status, start_time, now(), now()
      FROM disruption_versions
      WHERE version_no = 1
    `.execute(db)

    const app = createApp({ db, logger })
    type Body = { data: Array<{ description_changed_at: string | null }> }

    const body = (await (await app.request('/v1/disruptions')).json()) as Body
    expect(body.data[0]!.description_changed_at).toBeNull()
  })

  /**
   * Regression cover: GET /v1/disruptions
   * 500'd for every request as soon as any active disruption had a
   * non-null kind_meta. Root cause: disruption_impacts.kind_meta is a
   * jsonb column — the `pg` driver already deserializes it into a plain
   * object on select, but the read path additionally called JSON.parse()
   * on that already-parsed object, which throws ("[object Object]" is not
   * valid JSON — JSON.parse coerces its argument via String() first). The
   * bug lived in loadImpacts(), shared by both listDisruptions (this test)
   * and findDisruptionByPublicId, so it took down the list endpoint on
   * every request, not just the rarely-hit detail endpoint that had
   * exercised this code path before. No prior test imported an entry with
   * non-empty `attributes`, so nothing caught it.
   */
  it('serves a list and detail response for a disruption with a populated kind_meta', async () => {
    const feed = buildDisruptionsFeed([
      {
        name: 'ele-1',
        title: 'Rathaus',
        categoryId: 1,
        attributes: {
          reason: 'Aufzugsanlage ist wegen Bauarbeiten bis 2030 außer Betrieb!',
          location: 'U2 Bahnsteig Richtung Seestadt - Ausgang Rathaus',
          station: 'Rathaus',
          status: 'außer Betrieb',
          towards: 'U2 Seestadt',
        },
      },
    ])
    await runImport(fetchForFeed(feed))

    const app = createApp({ db, logger })

    const listRes = await app.request('/v1/disruptions')
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as {
      data: Array<{
        id: string
        kind: string
        kind_meta: Record<string, unknown> | null
        elevator_notice: string | null
      }>
    }
    expect(listBody.data).toHaveLength(1)
    expect(listBody.data[0]?.kind).toBe('elevator')
    // Real-time feed category 1 "Aufzugsstörungen" (ADR-0046).
    expect(listBody.data[0]?.elevator_notice).toBe('outage')
    expect(listBody.data[0]?.kind_meta).toEqual({
      reason: 'Aufzugsanlage ist wegen Bauarbeiten bis 2030 außer Betrieb!',
      location: 'U2 Bahnsteig Richtung Seestadt - Ausgang Rathaus',
      station: 'Rathaus',
      status: 'außer Betrieb',
      towards: 'U2 Seestadt',
    })

    const detailRes = await app.request(`/v1/disruptions/${listBody.data[0]!.id}`)
    expect(detailRes.status).toBe(200)
    const detailBody = (await detailRes.json()) as {
      data: { kind_meta: Record<string, unknown> | null; elevator_notice: string | null }
    }
    expect(detailBody.data.kind_meta).toEqual(listBody.data[0]?.kind_meta)
    expect(detailBody.data.elevator_notice).toBe('outage')
  })

  it('weaves the resolved station name into a terse "Störung Kurz" description that duplicates its title (ADR-0031)', async () => {
    await db
      .insertInto('monitor_stations')
      .values({
        id: 1,
        diva: 60200521,
        name: 'Gersthof',
        municipality: 'Wien',
        lat: 48.2,
        lon: 16.3,
      })
      .execute()
    await db
      .insertInto('monitor_platforms')
      .values({
        id: 10,
        station_id: 1,
        rbl: 521,
        line_name: '9',
        direction: 'R',
        sort_order: 1,
        platform_label: null,
        lat: 48.2,
        lon: 16.3,
      })
      .execute()

    // Live-observed shape: title and description are byte-identical, no
    // relatedLines at all (see docs/adr/0031-terse-short-disruption-enrichment.md).
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          {
            name: 'R521-0',
            title: 'Züge halten\nGegenüber',
            description: 'Züge halten\nGegenüber',
            categoryId: 3,
            relatedLines: [],
            relatedStops: [521],
          },
        ]),
      ),
    )

    const app = createApp({ db, logger })
    const res = await app.request('/v1/disruptions')
    const body = (await res.json()) as {
      data: Array<{ description: string; description_html: string; impacts: unknown[] }>
    }
    expect(body.data).toHaveLength(1)
    expect(body.data[0]?.description).toBe('Züge halten\nGegenüber (Gersthof)')
    expect(body.data[0]?.description_html).toBe('Züge halten\nGegenüber (Gersthof)')
    // The missing relatedLines field is a genuine, documented feed
    // limitation for this entry class, not something this enrichment
    // papers over — impacts stays empty (see the ADR's "impacts: []" note).
    expect(body.data[0]?.impacts).toEqual([])
  })

  it('leaves a description that genuinely differs from its title untouched, even with a resolved station', async () => {
    await db
      .insertInto('monitor_stations')
      .values({
        id: 1,
        diva: 60200521,
        name: 'Gersthof',
        municipality: 'Wien',
        lat: 48.2,
        lon: 16.3,
      })
      .execute()
    await db
      .insertInto('monitor_platforms')
      .values({
        id: 10,
        station_id: 1,
        rbl: 521,
        line_name: '9',
        direction: 'R',
        sort_order: 1,
        platform_label: null,
        lat: 48.2,
        lon: 16.3,
      })
      .execute()

    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          {
            name: 'R521-0',
            title: 'Züge halten',
            description: 'Ausführlichere Beschreibung des Vorfalls',
            categoryId: 3,
            relatedStops: [521],
          },
        ]),
      ),
    )

    const app = createApp({ db, logger })
    const res = await app.request('/v1/disruptions')
    const body = (await res.json()) as { data: Array<{ description: string }> }
    expect(body.data[0]?.description).toBe('Ausführlichere Beschreibung des Vorfalls')
  })

  it('escapes a resolved station name before appending it to description_html, but not the plain-text description', async () => {
    // Station names come from the periodically imported monitor_stations
    // CSV, not from sanitized feed HTML — a name containing HTML-special
    // characters must not be spliced into description_html unescaped.
    await db
      .insertInto('monitor_stations')
      .values({
        id: 1,
        diva: 60299999,
        name: `Karl<script>&"Marx'-Hof`,
        municipality: 'Wien',
        lat: 48.2,
        lon: 16.3,
      })
      .execute()
    await db
      .insertInto('monitor_platforms')
      .values({
        id: 10,
        station_id: 1,
        rbl: 999,
        line_name: '9',
        direction: 'R',
        sort_order: 1,
        platform_label: null,
        lat: 48.2,
        lon: 16.3,
      })
      .execute()

    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          {
            name: 'R999-0',
            title: 'Züge halten',
            description: 'Züge halten',
            categoryId: 3,
            relatedLines: [],
            relatedStops: [999],
          },
        ]),
      ),
    )

    const app = createApp({ db, logger })
    const res = await app.request('/v1/disruptions')
    const body = (await res.json()) as {
      data: Array<{ description: string; description_html: string }>
    }
    expect(body.data[0]?.description).toBe(`Züge halten (Karl<script>&"Marx'-Hof)`)
    expect(body.data[0]?.description_html).toBe(
      'Züge halten (Karl&lt;script&gt;&amp;&quot;Marx&#39;-Hof)',
    )
  })

  /**
   * Regression cover for the report "Aufzugstörungen sollen nicht
   * bevorzugt weiter oben angezeigt werden". Two independent mechanisms had
   * pushed elevator notices to the very top of every list:
   *
   *  - Postgres orders `start_time DESC` as NULLS FIRST, so notices with no
   *    announced window were pinned above every dated one.
   *  - Elevator entries carry Wiener Linien's next *repair slot* as their
   *    start time, which is routinely weeks in the future and therefore wins
   *    a plain descending sort.
   *
   * Measured against production before the fix: positions 0–21 of the active
   * list were elevator notices, the first real disruption came at 22.
   */
  it('sorts elevator notices last and never puts an unknown start time first', async () => {
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          // Future repair slot — would top a plain start_time DESC sort.
          {
            name: 'ele-future',
            title: 'Rathaus',
            categoryId: 1,
            startOffsetSeconds: 90 * 24 * 3600,
          },
          // No announced window at all — would be NULLS FIRST.
          { name: 'ele-undated', title: 'Pilgramgasse', categoryId: 1, noTime: true },
          { name: 'dis-older', title: 'U1: Verspätungen', startOffsetSeconds: 0 },
          { name: 'dis-newer', title: 'U2: Störung', startOffsetSeconds: 20_000 },
        ]),
      ),
    )

    const app = createApp({ db, logger })
    const res = await app.request('/v1/disruptions')
    const body = (await res.json()) as { data: Array<{ kind: string; title: string }> }

    expect(body.data.map((d) => d.kind)).toEqual([
      'disruption',
      'disruption',
      'elevator',
      'elevator',
    ])
    // Within the non-elevator group the newest still comes first.
    expect(body.data[0]?.title).toBe('U2: Störung')
    // Within the elevator group the dated one still beats the undated one.
    expect(body.data[2]?.title).toBe('Rathaus')
    expect(body.data[3]?.title).toBe('Pilgramgasse')
  })

  /**
   * Regression cover for the report that announcements dated
   * far in the future ("13A: Veranstaltung ab 25.09.2026", "Änderungen im
   * Liniennetz ab Herbst 2028") floated to the very top of the list — a
   * plain `start_time DESC` sort put "not happening yet" above "happening
   * right now" (see ADR-0016). The fix adds a not-yet-started criterion
   * ahead of the plain start_time sort, mirroring the pre-existing
   * elevator criterion above it.
   */
  it('does not let a future-dated announcement outrank an already-active disruption', async () => {
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          // Announced start far in the future — would top a plain
          // start_time DESC sort despite not affecting anyone yet.
          {
            name: 'announcement',
            title: 'Änderungen im Liniennetz ab Herbst 2028',
            startOffsetSeconds: 90 * 24 * 3600 * 20,
          },
          { name: 'dis-active', title: 'U1: Verspätungen', startOffsetSeconds: 0 },
        ]),
      ),
    )

    const app = createApp({ db, logger })
    const res = await app.request('/v1/disruptions')
    const body = (await res.json()) as { data: Array<{ title: string }> }

    expect(body.data.map((d) => d.title)).toEqual([
      'U1: Verspätungen',
      'Änderungen im Liniennetz ab Herbst 2028',
    ])
  })

  /**
   * ADR-0017: WL's real-time feed (trafficInfoList) assigns category 3
   * ("Stoerung Kurz") to both roadwork closures and unrelated acute
   * blockages, so a titled-as-"Bauarbeiten" entry from this feed used to
   * import as kind 'disruption' (acute) — the construction-title override
   * previously only applied to category 13296 (the news feed). Title from
   * an observed live-feed entry.
   */
  it('classifies a category-3 "Bauarbeiten"-titled real-time entry as construction, not acute', async () => {
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          {
            name: 'bauarbeiten-3a',
            title: 'Bauarbeiten\nBetrieb ab Stephansplatz >',
            categoryId: 3,
          },
        ]),
      ),
    )

    const app = createApp({ db, logger })
    const res = await app.request('/v1/disruptions')
    const body = (await res.json()) as { data: Array<{ title: string; kind: string }> }

    expect(body.data).toEqual([
      expect.objectContaining({
        title: 'Bauarbeiten\nBetrieb ab Stephansplatz >',
        kind: 'construction',
      }),
    ])
  })

  it('returns a 404 error envelope for an unknown slug', async () => {
    const app = createApp({ db, logger })
    const res = await app.request('/v1/disruptions/does-not-exist')

    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body).toMatchObject({ error: { code: 'not_found' } })
  })

  it('auto-vivifies lines referenced by the feed, exposed via GET /v1/lines when the line also has real monitor coverage', async () => {
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([{ name: 'abc-1', title: 'U1: Verspätungen', relatedLines: ['U1'] }]),
      ),
    )
    // A real, currently-operating line is also published on Wiener Linien's
    // own Abfahrtsmonitor board (monitor_platforms) — GET /v1/lines requires
    // that signal now (see lines-repository.ts's listLines EXISTS check), so
    // a bare disruption-import auto-vivification alone is no longer enough.
    await db
      .insertInto('monitor_stations')
      .values({
        id: 1,
        diva: 60200001,
        name: 'Teststation',
        municipality: 'Wien',
        lat: 48.2,
        lon: 16.3,
      })
      .execute()
    await db
      .insertInto('monitor_platforms')
      .values({
        id: 10,
        station_id: 1,
        rbl: 1234,
        line_name: 'U1',
        direction: 'H',
        sort_order: 1,
        platform_label: '1',
        lat: 48.2,
        lon: 16.3,
      })
      .execute()

    const app = createApp({ db, logger })
    const res = await app.request('/v1/lines')
    const body = (await res.json()) as {
      data: Array<{ name: string; mode: { slug: string } | null }>
    }

    const u1 = body.data.find((line) => line.name === 'U1')
    expect(u1).toBeDefined()
    expect(u1?.mode?.slug).toBe('u_bahn')
  })

  it('excludes a "ghost" line with no real Abfahrtsmonitor coverage from GET /v1/lines', async () => {
    // A specific train number or one-off replacement-service code the feed
    // happens to name (e.g. "RJ 263") auto-vivifies a lines row exactly like
    // a real line, but never appears on any real-time board under that
    // literal name — it must not show up as a browsable line.
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([
          { name: 'abc-2', title: 'RJ 263: Verspätung', relatedLines: ['RJ 263'] },
        ]),
      ),
    )

    const app = createApp({ db, logger })
    const res = await app.request('/v1/lines')
    const body = (await res.json()) as { data: Array<{ name: string }> }

    expect(body.data.find((line) => line.name === 'RJ 263')).toBeUndefined()
  })
})

describe('Wiener Linien disruptions import — retention', () => {
  it('prunes ImportRun rows older than the configured retention window', async () => {
    await runImport(
      fetchForFeed(buildDisruptionsFeed([{ name: 'abc-1', title: 'U1: Verspätungen' }])),
    )
    expect(await countRows('import_runs')).toBe(1)

    // Backdate the run beyond the test config's retention window, then run
    // again — pruneOldImportRuns runs at the end of every job (see
    // run-wiener-linien-import.ts), not as a separate forgettable task.
    await db
      .updateTable('import_runs')
      .set({
        started_at: new Date(
          Date.now() - (config.IMPORT_RUN_RETENTION_DAYS + 1) * 24 * 60 * 60 * 1000,
        ),
      })
      .execute()

    await runImport(
      fetchForFeed(buildDisruptionsFeed([{ name: 'abc-1', title: 'U1: Verspätungen' }])),
    )

    // Only the just-created run should remain — the backdated one was pruned.
    expect(await countRows('import_runs')).toBe(1)
  })
})

describe('Wiener Linien disruptions import — slot ids and event identity (ADR-0037)', () => {
  const fixtureDir = path.join(__dirname, 'fixtures')

  async function loadJson<T>(name: string): Promise<T> {
    return JSON.parse(await fs.readFile(path.join(fixtureDir, name), 'utf8')) as T
  }

  interface ReconstructedFixture {
    trafficInfoCategoryGroups: unknown[]
    trafficInfoCategories: unknown[]
    ticks: { rescue: unknown[]; police: unknown[] }
  }

  async function titlesOf(disruptionId: number): Promise<string[]> {
    const rows = await db
      .selectFrom('disruption_versions')
      .select('title')
      .where('disruption_id', '=', disruptionId)
      .orderBy('version_no')
      .execute()
    return rows.map((r) => r.title)
  }

  it('replays the live line-18 case: a continuously observed slot pair switching cause becomes three separate events', async () => {
    // Pre-switch ticks come from a *reconstructed* fixture (see
    // tests/integration/fixtures/README.md); the last tick is the observed
    // post-switch snapshot, unchanged.
    const reconstructed = await loadJson<ReconstructedFixture>(
      'wl-traffic-line18-reconstructed-pre-switch.json',
    )
    const observed = await loadJson<unknown>('wl-traffic-line18-observed-2026-09-27T1729Z.json')
    const tick = (trafficInfos: unknown[]) => ({
      data: {
        trafficInfoCategoryGroups: reconstructed.trafficInfoCategoryGroups,
        trafficInfoCategories: reconstructed.trafficInfoCategories,
        trafficInfos,
      },
    })

    await runImport(fetchForFeed(tick(reconstructed.ticks.rescue)))
    expect(await countRows('disruptions')).toBe(1)
    const rescue = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
    // Slug v3 (ADR-0051) carries no title; the titles are checked below.
    expect(rescue.public_id).toMatch(/^18-\d{4}-\d{2}-\d{2}-[23456789bcdfghjkmnpqrstvwxz]{5}$/)

    await runImport(fetchForFeed(tick(reconstructed.ticks.police)))
    await runImport(fetchForFeed(observed))

    const rows = await db.selectFrom('disruptions').selectAll().orderBy('id').execute()
    expect(rows).toHaveLength(3)
    const [rescueRow, policeRow, eventRow] = rows
    // Each history holds exactly one real event (an ended one also carries
    // its termination snapshot, with the same text).
    const distinct = async (id: number) => [...new Set(await titlesOf(id))]
    expect(await distinct(rescueRow!.id)).toEqual(['Fahrtbehinderung\nwegen Rettungseinsatz'])
    expect(await distinct(policeRow!.id)).toEqual(['Fahrtbehinderung\nwegen Polizeieinsatz'])
    expect(await distinct(eventRow!.id)).toEqual(['Veranstaltung\nBetrieb ab Schlachthausgasse'])
    expect(rescueRow!.public_id).toBe(rescue.public_id)
    expect(rescueRow!.status).toBe('deleted')
    expect(policeRow!.public_id).toMatch(/^18-\d{4}-\d{2}-\d{2}-[23456789bcdfghjkmnpqrstvwxz]{5}$/)
    expect(policeRow!.status).toBe('deleted')
    expect(eventRow!.public_id).toMatch(/^18-\d{4}-\d{2}-\d{2}-[23456789bcdfghjkmnpqrstvwxz]{5}$/)
    expect(new Set(rows.map((row) => row.public_id)).size).toBe(3)
    expect(eventRow!.status).toBe('active')

    for (const slot of ['R3607-118', 'R2750-118']) {
      const refs = await db
        .selectFrom('external_references')
        .select(['entity_id', 'retired_at'])
        .where('external_id', '=', slot)
        .orderBy('id')
        .execute()
      expect(refs.map((r) => r.entity_id)).toEqual([rescueRow!.id, policeRow!.id, eventRow!.id])
      expect(refs.map((r) => r.retired_at === null)).toEqual([false, false, true])
    }
  })

  it('keeps a continuously observed slot together when its text changes after days without a recognisable cause', async () => {
    const slot = (description: string) =>
      buildDisruptionsFeed([{ name: 'R100-126', title: 'Züge halten', description }])
    await runImport(fetchForFeed(slot('in der Tokiostraße')))
    const original = await db.selectFrom('disruptions').select('id').executeTakeFirstOrThrow()
    // Content unchanged for days — not a split signal on its own (ADR-0037).
    await db
      .updateTable('disruptions')
      .set({ last_changed_at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) })
      .execute()
    await runImport(fetchForFeed(slot('in der Tokiostraße')))

    await runImport(fetchForFeed(slot('bei Linie 25, Richtung Aspern')))

    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('external_references')).toBe(1)
    expect(await titlesOf(original.id)).toHaveLength(2)
  })

  it('starts a new event when a slot returns after a confirmed absence, even with identical text', async () => {
    const a = {
      name: 'R200-125',
      title: 'Gleisbauarbeiten',
      description: 'Ersatzverkehr',
      startOffsetSeconds: 0,
    }
    const b = {
      name: 'R201-125',
      title: 'Gleisbauarbeiten',
      description: 'Ersatzverkehr',
      startOffsetSeconds: 100,
    }
    await runImport(fetchForFeed(buildDisruptionsFeed([a, b])))
    expect(await countRows('disruptions')).toBe(1)
    const group = await db.selectFrom('disruptions').select('id').executeTakeFirstOrThrow()

    // B is missing from two accepted snapshots (small active set, so the
    // deletion guard accepts them): pending, then absent. A keeps the group alive.
    await runImport(fetchForFeed(buildDisruptionsFeed([a])))
    await runImport(fetchForFeed(buildDisruptionsFeed([a])))

    // B returns with the same text but a new start (a new real event there).
    await runImport(
      fetchForFeed(buildDisruptionsFeed([a, { ...b, startOffsetSeconds: 4 * 60 * 60 }])),
    )

    expect(await countRows('disruptions')).toBe(2)
    const bRefs = await db
      .selectFrom('external_references')
      .select(['entity_id', 'retired_at'])
      .where('external_id', '=', 'R201-125')
      .orderBy('id')
      .execute()
    expect(bRefs).toHaveLength(2)
    expect(bRefs[0]).toMatchObject({ entity_id: group.id })
    expect(bRefs[0]!.retired_at).not.toBeNull()
    expect(bRefs[1]!.entity_id).not.toBe(group.id)
    expect(bRefs[1]!.retired_at).toBeNull()
    const groupRow = await db
      .selectFrom('disruptions')
      .select('status')
      .where('id', '=', group.id)
      .executeTakeFirstOrThrow()
    expect(groupRow.status).toBe('active')
  })

  it('never treats snapshots the deletion guard blocked as an absence (outage on our or the provider side)', async () => {
    const slots = (suffix: string, names: number[]) =>
      buildDisruptionsFeed(
        names.map((n) => ({
          name: `R30${n}-126`,
          title: 'Züge halten',
          description: `in der Haltestelle ${n}${suffix}`,
          startOffsetSeconds: n * 10_000,
        })),
      )
    const all = [1, 2, 3, 4, 5, 6]
    await runImport(fetchForFeed(slots('', all)))
    expect(await countRows('disruptions')).toBe(6)

    // Five of six missing: the guard blocks termination and presence.
    await runImport(fetchForFeed(slots('', [1])))
    await runImport(fetchForFeed(slots('', [1])))
    const absent = await db
      .selectFrom('disruption_member_state')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('is_present', '=', false)
      .executeTakeFirstOrThrow()
    expect(Number(absent.count)).toBe(0)

    // Back with changed text and no recognisable cause: same events.
    await runImport(fetchForFeed(slots(' (geändert)', all)))
    expect(await countRows('disruptions')).toBe(6)
    const retired = await db
      .selectFrom('external_references')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('retired_at', 'is not', null)
      .executeTakeFirstOrThrow()
    expect(Number(retired.count)).toBe(0)
  })

  it('groups the line-18 variants that differ only by a trailing arrow, without flip-flopping versions', async () => {
    const feed = buildDisruptionsFeed([
      {
        name: 'R3605-118',
        title: 'Veranstaltung\nBetrieb ab Schlachthausgasse >',
        description: 'Veranstaltung\nBetrieb ab Schlachthausgasse >',
        relatedLines: ['18'],
        startOffsetSeconds: 0,
      },
      {
        name: 'R3607-118',
        title: 'Veranstaltung\nBetrieb ab Schlachthausgasse',
        description: 'Veranstaltung\nBetrieb ab Schlachthausgasse',
        relatedLines: ['18'],
        startOffsetSeconds: 60,
      },
      // Documented residual case: different wording stays separate.
      {
        name: 'R3604-118',
        title: 'Fahrtbehinderung\nVeranstaltung',
        description: 'Fahrtbehinderung\nVeranstaltung',
        relatedLines: ['18'],
        startOffsetSeconds: 120,
      },
    ])
    for (let i = 0; i < 3; i++) await runImport(fetchForFeed(feed))

    expect(await countRows('disruptions')).toBe(2)
    expect(await countRows('disruption_versions')).toBe(2)
    const grouped = await db
      .selectFrom('disruptions')
      .select(['id', 'title'])
      .where('title', 'like', 'Veranstaltung%')
      .executeTakeFirstOrThrow()
    const members = await db
      .selectFrom('external_references')
      .select('external_id')
      .where('entity_id', '=', grouped.id)
      .orderBy('external_id')
      .execute()
    expect(members.map((m) => m.external_id)).toEqual(['R3605-118', 'R3607-118'])
  })

  it('rewrites a legacy grouping key on an unchanged resync, without a new version', async () => {
    const feed = buildDisruptionsFeed([{ name: 'R400-125', title: 'Gleisbauarbeiten' }])
    await runImport(fetchForFeed(feed))
    await db.updateTable('disruptions').set({ grouping_key: 'a3f1legacyhash' }).execute()

    await runImport(fetchForFeed(feed))

    const row = await db.selectFrom('disruptions').select('grouping_key').executeTakeFirstOrThrow()
    expect(row.grouping_key.startsWith('v2:')).toBe(true)
    expect(await countRows('disruption_versions')).toBe(1)
  })

  it('uses the disruption text for a member without stored content only when the member key proves it', async () => {
    const before = { name: 'R500-118', title: 'Fahrtbehinderung\nwegen Rettungseinsatz' }
    const after = { name: 'R500-118', title: 'Veranstaltung\nBetrieb ab Schlachthausgasse' }

    // Proven: the member's own key equals the disruption's → its text is known.
    await runImport(fetchForFeed(buildDisruptionsFeed([before])))
    await db
      .updateTable('disruption_member_state')
      .set({ title: null, description: null })
      .execute()
    await runImport(fetchForFeed(buildDisruptionsFeed([after])))
    expect(await countRows('disruptions')).toBe(2)

    // Not provable: a different member key → no evidence, no split.
    await truncateDynamicTables()
    await runImport(fetchForFeed(buildDisruptionsFeed([before])))
    await db
      .updateTable('disruption_member_state')
      .set({ title: null, description: null })
      .execute()
    await db.updateTable('external_references').set({ grouping_key: 'v2:someone-else' }).execute()
    await runImport(fetchForFeed(buildDisruptionsFeed([after])))
    expect(await countRows('disruptions')).toBe(1)
  })
})

describe('Wiener Linien disruptions import — word-identical follow-up messages (Nachtrag 2026-11)', () => {
  // WL re-issues construction stop notices every day with the same text:
  // valid until 23:59, gone overnight, back at ~04:45 with a new window.
  const SLOT = 'R1234-26E'
  const NOTICE = {
    name: SLOT,
    title: 'Haltestelle Donaufelder Straße verlegt',
    description: 'Wegen Bauarbeiten hält die Linie 26E in der Donaufelder Straße 50 m weiter.',
    relatedLines: ['26E'],
    startOffsetSeconds: 0,
  }
  // 18.11.2026 23:59 and 19.11.2026 23:59 Vienna (CET).
  const END_DAY_1 = new Date('2026-11-18T22:59:00Z')
  const END_DAY_2 = new Date('2026-11-19T22:59:00Z')
  const FAR_FUTURE = new Date('2027-06-01T00:00:00Z')
  const others = [
    { name: 'other-1', title: 'Störung A', startOffsetSeconds: 100_000, endAt: FAR_FUTURE },
    { name: 'other-2', title: 'Störung B', startOffsetSeconds: 200_000, endAt: FAR_FUTURE },
  ]

  afterEach(() => {
    vi.useRealTimers()
  })

  async function importAt(iso: string, entries: DisruptionEntrySpec[]) {
    vi.setSystemTime(new Date(iso))
    return runImport(fetchForFeed(buildDisruptionsFeed(entries)))
  }

  async function disruptionsForSlot() {
    return db
      .selectFrom('external_references')
      .innerJoin('disruptions', 'disruptions.id', 'external_references.entity_id')
      .select([
        'disruptions.id',
        'disruptions.public_id',
        'disruptions.status',
        'disruptions.end_time',
      ])
      .where('external_references.entity_type', '=', 'disruption')
      .where('external_references.external_id', '=', SLOT)
      .orderBy('disruptions.id')
      .execute()
  }

  async function runDailyCycle(reissueAt: string, reissued: DisruptionEntrySpec) {
    vi.useFakeTimers({ toFake: ['Date'] })
    expect(
      await importAt('2026-11-18T12:00:00Z', [{ ...NOTICE, endAt: END_DAY_1 }, ...others]),
    ).toBe('success')
    // Gone after its announced end: terminated as regularly expired.
    expect(await importAt('2026-11-18T23:05:00Z', others)).toBe('success')
    expect((await disruptionsForSlot()).map((d) => d.status)).toEqual(['deleted'])
    expect(await importAt(reissueAt, [reissued, ...others])).toBe('success')
    return disruptionsForSlot()
  }

  it('resumes the same disruption when the notice comes back word-identical the next morning', async () => {
    const rows = await runDailyCycle('2026-11-19T03:45:00Z', {
      ...NOTICE,
      startOffsetSeconds: 90_000,
      endAt: END_DAY_2,
    })

    expect(rows).toHaveLength(1)
    expect(rows[0]?.status).toBe('active')
    expect(new Date(rows[0]!.end_time!).toISOString()).toBe(END_DAY_2.toISOString())
    const statuses = await db
      .selectFrom('disruption_versions')
      .select(['status'])
      .where('disruption_id', '=', rows[0]!.id)
      .orderBy('version_no')
      .execute()
    expect(statuses.map((v) => v.status)).toEqual(['active', 'deleted', 'active'])
  })

  it('starts a new disruption when the notice only comes back after 08:00', async () => {
    const rows = await runDailyCycle('2026-11-19T07:30:00Z', {
      ...NOTICE,
      startOffsetSeconds: 90_000,
      endAt: END_DAY_2,
    })

    expect(rows.map((d) => d.status)).toEqual(['deleted', 'active'])
  })

  it('starts a new disruption when the text changed overnight', async () => {
    const rows = await runDailyCycle('2026-11-19T03:45:00Z', {
      ...NOTICE,
      description: 'Wegen Gleisbauarbeiten hält die Linie 26E in der Brünner Straße.',
      startOffsetSeconds: 90_000,
      endAt: END_DAY_2,
    })

    expect(rows.map((d) => d.status)).toEqual(['deleted', 'active'])
  })
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { sql } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import pino from 'pino'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { validateDisruptionsFeed } from '../../src/modules/disruptions/domain/feed-validator.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { mapDisruptionsFeed } from '../../src/providers/wiener-linien/mapping.js'
import { WienerLinienDisruptionProvider } from '../../src/providers/wiener-linien/wl-client.js'
import { runWienerLinienImportJob } from '../../src/jobs/run-wiener-linien-import.js'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch.js'
import { loadTestConfig } from './helpers/test-config.js'
import type { DisruptionEntrySpec } from './helpers/wl-feed-fixtures.js'
import type { Kysely } from 'kysely'
import { buildDisruptionsFeed } from './helpers/wl-feed-fixtures.js'
import type * as ResumptionModule from '../../src/modules/disruptions/domain/word-identical-resumption.js'
import { mergeWordIdenticalFollowUps } from '../../src/modules/disruptions/follow-up-merge-repository.js'

/**
 * Backlog merge of word-identical follow-up messages (Nachtrag 2026-11 zu
 * ADR-0024/ADR-0037). The backlog is produced by the real import with the
 * resumption rule switched off — exactly how those chains came about before
 * the rule shipped — and then merged with it switched back on.
 */

const resumption = vi.hoisted(() => ({ enabled: true }))
vi.mock(
  '../../src/modules/disruptions/domain/word-identical-resumption.js',
  async (importOriginal) => {
    const original = await importOriginal<typeof ResumptionModule>()
    return {
      ...original,
      isWordIdenticalResumption: (
        input: Parameters<typeof original.isWordIdenticalResumption>[0],
      ) => resumption.enabled && original.isWordIdenticalResumption(input),
    }
  },
)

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

function runImport(feed: unknown) {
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
      fakeFetch({ [config.WL_DISRUPTIONS_FEED_URL]: jsonResponse(feed) }),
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
  await sql`TRUNCATE TABLE disruption_media, disruption_versions, disruption_impacts, external_references, disruptions, disruption_redirects, lines, import_runs, source_status, monitor_platforms, monitor_stations RESTART IDENTITY CASCADE`.execute(
    db,
  )
})

afterEach(() => {
  vi.useRealTimers()
  resumption.enabled = true
})

const SLOT = 'R1234-26E'
const NOTICE = {
  name: SLOT,
  title: 'Haltestelle Donaufelder Straße verlegt',
  description: 'Wegen Bauarbeiten hält die Linie 26E in der Donaufelder Straße 50 m weiter.',
  relatedLines: ['26E'],
}
const FAR_FUTURE = new Date('2027-06-01T00:00:00Z')
const OTHERS: DisruptionEntrySpec[] = [
  { name: 'other-1', title: 'Störung A', startOffsetSeconds: 100_000, endAt: FAR_FUTURE },
  { name: 'other-2', title: 'Störung B', startOffsetSeconds: 200_000, endAt: FAR_FUTURE },
]

async function importAt(iso: string, entries: DisruptionEntrySpec[]) {
  vi.setSystemTime(new Date(iso))
  expect(await runImport(buildDisruptionsFeed(entries))).toBe('success')
}

/** Three days of the same notice (18.–20.11.), each day its own Disruption. */
async function buildBacklog(): Promise<void> {
  resumption.enabled = false
  vi.useFakeTimers({ toFake: ['Date'] })
  for (const [i, date] of ['2026-11-18', '2026-11-19', '2026-11-20'].entries()) {
    await importAt(`${date}T03:45:00Z`, [
      { ...NOTICE, startOffsetSeconds: i * 86_400, endAt: new Date(`${date}T22:59:00Z`) },
      ...OTHERS,
    ])
    if (i < 2) await importAt(`${date}T23:05:00Z`, OTHERS)
  }
  resumption.enabled = true
}

async function slotDisruptions() {
  return db
    .selectFrom('disruptions')
    .select(['id', 'public_id', 'status'])
    .where('title', '=', NOTICE.title)
    .orderBy('id')
    .execute()
}

describe('merge word-identical follow-ups (backlog)', () => {
  it('folds a daily chain into the oldest disruption, keeps the history and redirects the slugs', async () => {
    await buildBacklog()
    const before = await slotDisruptions()
    expect(before.map((d) => d.status)).toEqual(['deleted', 'deleted', 'active'])

    const result = await db
      .transaction()
      .execute((trx) => mergeWordIdenticalFollowUps(trx, { providerId: 'wiener-linien' }))

    expect(result.merged).toBe(2)
    expect(result.chains).toHaveLength(1)
    expect(result.chains[0]).toMatchObject({
      canonicalPublicId: before[0]!.public_id,
      followUpPublicIds: [before[1]!.public_id, before[2]!.public_id],
      lineNames: ['26E'],
      status: 'active',
      nightLine: false,
    })

    const after = await slotDisruptions()
    expect(after).toEqual([{ ...before[0], status: 'active' }])

    const versions = await db
      .selectFrom('disruption_versions')
      .select(['version_no', 'status', 'valid_to'])
      .where('disruption_id', '=', before[0]!.id)
      .orderBy('version_no')
      .execute()
    expect(versions.map((v) => [v.version_no, v.status])).toEqual([
      [1, 'active'],
      [2, 'deleted'],
      [3, 'active'],
      [4, 'deleted'],
      [5, 'active'],
    ])
    expect(versions.slice(0, -1).every((v) => v.valid_to !== null)).toBe(true)

    const redirects = await db
      .selectFrom('disruption_redirects')
      .select(['legacy_id', 'disruption_id'])
      .orderBy('legacy_id')
      .execute()
    expect(redirects).toEqual(
      [before[1]!.public_id, before[2]!.public_id]
        .sort()
        .map((legacy_id) => ({ legacy_id, disruption_id: before[0]!.id })),
    )

    // The next tick keeps updating the merged row instead of splitting again.
    vi.useFakeTimers({ toFake: ['Date'] })
    await importAt('2026-11-20T12:00:00Z', [
      { ...NOTICE, startOffsetSeconds: 2 * 86_400, endAt: new Date('2026-11-20T22:59:00Z') },
      ...OTHERS,
    ])
    expect(await slotDisruptions()).toEqual([{ ...before[0], status: 'active' }])
  })

  it('finds nothing to merge on a second run', async () => {
    await buildBacklog()
    await db
      .transaction()
      .execute((trx) => mergeWordIdenticalFollowUps(trx, { providerId: 'wiener-linien' }))
    const again = await db
      .transaction()
      .execute((trx) => mergeWordIdenticalFollowUps(trx, { providerId: 'wiener-linien' }))
    expect(again.merged).toBe(0)
  })
})

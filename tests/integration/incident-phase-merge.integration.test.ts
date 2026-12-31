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
import type * as PhaseModule from '../../src/modules/disruptions/domain/incident-phase-merge.js'
import { NEWS_SCOPE_CATEGORY_IDS } from '../../src/modules/disruptions/disruptions-repository.js'
import { mergeIncidentPhases } from '../../src/modules/disruptions/incident-phase-merge-repository.js'

/**
 * Phases of one incident (Nachtrag 2026-11-20 zu ADR-0040). The backlog is
 * produced by the real import with the merge switched off — exactly how those
 * pairs came about before the rule shipped.
 */
const phaseMerge = vi.hoisted(() => ({ enabled: true }))
vi.mock('../../src/modules/disruptions/domain/incident-phase-merge.js', async (importOriginal) => {
  const original = await importOriginal<typeof PhaseModule>()
  return {
    ...original,
    planIncidentPhaseMerges: (
      candidates: Parameters<typeof original.planIncidentPhaseMerges>[0],
    ) => (phaseMerge.enabled ? original.planIncidentPhaseMerges(candidates) : []),
  }
})

/**
 * Backlog merge of word-identical follow-up messages (Nachtrag 2026-11 zu
 * ADR-0024/ADR-0037). The backlog is produced by the real import with the
 * resumption rule switched off — exactly how those chains came about before
 * the rule shipped — and then merged with it switched back on.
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
  phaseMerge.enabled = true
})

const START = new Date('2026-11-20T16:05:00Z')
const RESUME = new Date('2026-11-20T16:18:00Z')
const TITLE = '12: Verkehrsunfall'
const PHASE_1: DisruptionEntrySpec = {
  name: 'R4711-112',
  title: TITLE,
  description:
    'Linie 12: Fahrtbehinderung in Richtung Josefstädter Straße U. Grund: Verkehrsunfall im Bereich Dresdner Straße.',
  categoryId: 2,
  startAt: START,
  resumeAt: RESUME,
  relatedLines: ['12'],
}
const PHASE_2: DisruptionEntrySpec = {
  ...PHASE_1,
  name: 'R4712-112',
  description: 'Linie 12: Nach einer Fahrtbehinderung kommt es zu unterschiedlichen Intervallen.',
}
const FAR_FUTURE = new Date('2027-06-01T00:00:00Z')
const OTHERS: DisruptionEntrySpec[] = [
  {
    name: 'other-1',
    title: 'Störung A',
    categoryId: 2,
    startOffsetSeconds: 100_000,
    endAt: FAR_FUTURE,
  },
  {
    name: 'other-2',
    title: 'Störung B',
    categoryId: 2,
    startOffsetSeconds: 200_000,
    endAt: FAR_FUTURE,
  },
  {
    name: 'other-3',
    title: 'Störung C',
    categoryId: 2,
    startOffsetSeconds: 300_000,
    endAt: FAR_FUTURE,
  },
]

async function importAt(iso: string, entries: DisruptionEntrySpec[]) {
  vi.setSystemTime(new Date(iso))
  expect(await runImport(buildDisruptionsFeed(entries))).toBe('success')
}

async function incidentRows() {
  return db
    .selectFrom('disruptions')
    .select(['id', 'public_id', 'status', 'description'])
    .where('title', '=', TITLE)
    .orderBy('id')
    .execute()
}

describe('incident phases (Nachtrag 2026-11-20 zu ADR-0040)', () => {
  it('folds the ended phase into the continuing one, keeps its text in the history and redirects its slug', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    // Live case Linie 12, 20.11.2026: both phases arrive in the same tick.
    await importAt('2026-11-20T16:20:02Z', [PHASE_1, PHASE_2, ...OTHERS])
    const before = await incidentRows()
    expect(before).toHaveLength(2)
    expect(before.map((d) => d.status)).toEqual(['active', 'active'])
    const phase1 = before.find((d) => d.description === PHASE_1.description)!
    const phase2 = before.find((d) => d.description === PHASE_2.description)!

    // Phase 1 leaves the feed; phase 2 goes on.
    await importAt('2026-11-20T16:25:02Z', [PHASE_2, ...OTHERS])
    await importAt('2026-11-20T16:30:02Z', [PHASE_2, ...OTHERS])

    const after = await incidentRows()
    expect(after).toEqual([{ ...phase2, status: 'active' }])

    const versions = await db
      .selectFrom('disruption_versions')
      .select(['version_no', 'status', 'description', 'valid_from', 'valid_to'])
      .where('disruption_id', '=', phase2.id)
      .orderBy('version_no')
      .execute()
    expect(versions[0]!.valid_to).toEqual(versions[1]!.valid_from)
    expect(versions[1]!.valid_to).toBeNull()
    expect(versions.map((v) => [v.version_no, v.status, v.description])).toEqual([
      [1, 'active', PHASE_1.description],
      [2, 'active', PHASE_2.description],
    ])

    const redirects = await db
      .selectFrom('disruption_redirects')
      .select(['legacy_id', 'disruption_id'])
      .execute()
    expect(redirects).toEqual([{ legacy_id: phase1.public_id, disruption_id: phase2.id }])

    const references = await db
      .selectFrom('external_references')
      .select(['external_id', 'entity_id', sql<boolean>`retired_at is not null`.as('retired')])
      .where('external_id', 'in', [PHASE_1.name, PHASE_2.name])
      .orderBy('external_id')
      .execute()
    expect(references).toEqual([
      { external_id: PHASE_1.name, entity_id: phase2.id, retired: true },
      { external_id: PHASE_2.name, entity_id: phase2.id, retired: false },
    ])

    // Stable afterwards: the next tick neither splits nor merges again.
    await importAt('2026-11-20T16:35:02Z', [PHASE_2, ...OTHERS])
    expect(await incidentRows()).toEqual([{ ...phase2, status: 'active' }])
  })

  it('folds phases that follow each other (phase 1 alone, then phase 2)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await importAt('2026-11-20T16:10:02Z', [PHASE_1, ...OTHERS])
    await importAt('2026-11-20T16:20:02Z', [PHASE_1, PHASE_2, ...OTHERS])
    await importAt('2026-11-20T16:25:02Z', [PHASE_2, ...OTHERS])
    await importAt('2026-11-20T16:30:02Z', [PHASE_2, ...OTHERS])

    const rows = await incidentRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ status: 'active', description: PHASE_2.description })
    const versions = await db
      .selectFrom('disruption_versions')
      .select(['version_no', 'description'])
      .where('disruption_id', '=', rows[0]!.id)
      .orderBy('version_no')
      .execute()
    expect(versions.map((v) => v.description)).toEqual([PHASE_1.description, PHASE_2.description])
  })

  it('leaves two phases apart while both are active', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await importAt('2026-11-20T16:20:02Z', [PHASE_1, PHASE_2, ...OTHERS])
    await importAt('2026-11-20T16:25:02Z', [PHASE_1, PHASE_2, ...OTHERS])
    expect((await incidentRows()).map((d) => d.status)).toEqual(['active', 'active'])
  })

  it('does not fold an unrelated incident on the same line', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const other: DisruptionEntrySpec = {
      ...PHASE_2,
      startAt: new Date('2026-11-20T16:10:00Z'),
    }
    await importAt('2026-11-20T16:20:02Z', [PHASE_1, other, ...OTHERS])
    await importAt('2026-11-20T16:25:02Z', [other, ...OTHERS])
    await importAt('2026-11-20T16:30:02Z', [other, ...OTHERS])
    expect((await incidentRows()).map((d) => d.status)).toEqual(['deleted', 'active'])
  })

  it('folds the backlog with the CLI, also when every phase has ended', async () => {
    phaseMerge.enabled = false
    vi.useFakeTimers({ toFake: ['Date'] })
    await importAt('2026-11-20T16:10:02Z', [PHASE_1, ...OTHERS])
    await importAt('2026-11-20T16:20:02Z', [PHASE_1, PHASE_2, ...OTHERS])
    for (const at of ['16:25:02', '16:30:02', '16:35:02', '16:40:02']) {
      await importAt(`2026-11-20T${at}Z`, [PHASE_2, ...OTHERS])
    }
    for (const at of ['16:45:02', '16:50:02', '16:55:02']) {
      await importAt(`2026-11-20T${at}Z`, OTHERS)
    }
    vi.useRealTimers()
    const before = await incidentRows()
    expect(before.map((d) => d.status)).toEqual(['deleted', 'deleted'])
    phaseMerge.enabled = true

    const run = () =>
      db.transaction().execute((trx) =>
        mergeIncidentPhases(trx, {
          providerId: 'wiener-linien',
          newsCategoryIds: NEWS_SCOPE_CATEGORY_IDS,
          scope: { mode: 'backlog' },
        }),
      )
    const result = await run()
    expect(result.merged).toBe(1)
    expect(result.merges).toEqual([
      {
        survivorPublicId: before[1]!.public_id,
        foldedPublicIds: [before[0]!.public_id],
        title: TITLE,
        lineNames: ['12'],
        kind: 'disruption',
        startTime: START.toISOString(),
        status: 'deleted',
      },
    ])
    expect(await incidentRows()).toEqual([before[1]])
    const versions = await db
      .selectFrom('disruption_versions')
      .select(['version_no', 'status', 'description'])
      .where('disruption_id', '=', before[1]!.id)
      .orderBy('version_no')
      .execute()
    expect(versions.map((v) => [v.version_no, v.status, v.description])).toEqual([
      [1, 'active', PHASE_1.description],
      [2, 'active', PHASE_2.description],
      [3, 'deleted', PHASE_2.description],
    ])

    expect((await run()).merged).toBe(0)
  })
})

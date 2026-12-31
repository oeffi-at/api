// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { PostgresQueryCompiler, sql } from 'kysely'
import type {
  Kysely,
  KyselyPlugin,
  PluginTransformQueryArgs,
  PluginTransformResultArgs,
  QueryResult,
  RootOperationNode,
  Transaction,
  UnknownRow,
} from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import pino from 'pino'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
  backfillGroupingKeysV2,
  findContaminatedDisruptions,
  findDivergedGroups,
  rewindContaminatedDisruption,
} from '../../src/modules/disruptions/disruptions-repository.js'
import { computeLegacyGroupingKey } from '../../src/modules/disruptions/domain/content-hash.js'
import { validateDisruptionsFeed } from '../../src/modules/disruptions/domain/feed-validator.js'
import { runWienerLinienImportJob } from '../../src/jobs/run-wiener-linien-import.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { mapDisruptionsFeed } from '../../src/providers/wiener-linien/mapping.js'
import { WienerLinienDisruptionProvider } from '../../src/providers/wiener-linien/wl-client.js'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch.js'
import { loadTestConfig } from './helpers/test-config.js'
import { buildDisruptionsFeed } from './helpers/wl-feed-fixtures.js'

/**
 * ADR-0037 historical repair: the read-only contamination report, the
 * `--split-off` rewind (versions moved, member timelines cut at the first
 * foreign version), the grouping-key v2 backfill, and the issue-#27
 * regression (constant bind-parameter count regardless of data size).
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

const MINUTE_MS = 60 * 1000
const RESCUE = 'Fahrtbehinderung\nwegen Rettungseinsatz'
const POLICE = 'Fahrtbehinderung\nwegen Polizeieinsatz'
const EVENT = 'Veranstaltung\nBetrieb ab Schlachthausgasse'

async function truncateDynamicTables(): Promise<void> {
  await sql`TRUNCATE TABLE disruption_media, disruption_versions, disruption_impacts, external_references, disruptions, lines, import_runs, source_status, editorial_notices RESTART IDENTITY CASCADE`.execute(
    db,
  )
}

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

/**
 * Recreates a pre-ADR-0037 contamination: slot R3607-118 is imported as a
 * rescue operation, then — as the old continuity rule allowed — the same
 * row got a police version (T+5 min, its own import run) and an event
 * version (T+30 min), with the reference and member state overwritten by
 * the latest event. Returns the relevant ids and times.
 */
async function seedContaminatedLine18() {
  await runImport(
    buildDisruptionsFeed([
      { name: 'R3607-118', title: RESCUE, description: RESCUE, relatedLines: ['18'] },
    ]),
  )
  const disruption = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
  const v1 = await db
    .selectFrom('disruption_versions')
    .selectAll()
    .where('disruption_id', '=', disruption.id)
    .executeTakeFirstOrThrow()
  const firstRun = await db.selectFrom('import_runs').selectAll().executeTakeFirstOrThrow()
  const t0 = new Date(v1.valid_from)
  const cutAt = new Date(t0.getTime() + 5 * MINUTE_MS)
  const eventAt = new Date(t0.getTime() + 30 * MINUTE_MS)
  const lastSeen = new Date(t0.getTime() + 45 * MINUTE_MS)

  const insertRun = (startedAt: Date) =>
    db
      .insertInto('import_runs')
      .values({
        provider_id: 'wiener-linien',
        source: 'wl_traffic',
        started_at: startedAt,
        finished_at: startedAt,
        status: 'success',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
  const policeRun = await insertRun(cutAt)
  const eventRun = await insertRun(eventAt)

  await db
    .insertInto('disruption_versions')
    .values([
      {
        disruption_id: disruption.id,
        version_no: 2,
        content_hash: 'police-hash',
        valid_from: cutAt,
        title: POLICE,
        description: POLICE,
        description_html: POLICE,
        status: 'active',
        import_run_id: policeRun.id,
      },
      {
        disruption_id: disruption.id,
        version_no: 3,
        content_hash: 'event-hash',
        valid_from: eventAt,
        title: EVENT,
        description: EVENT,
        description_html: `${EVENT}<img src="/v1/media/skizze_1.png">`,
        status: 'active',
        import_run_id: eventRun.id,
      },
    ])
    .execute()
  await db
    .updateTable('disruptions')
    .set({
      title: EVENT,
      description: EVENT,
      description_html: `${EVENT}<img src="/v1/media/skizze_1.png">`,
      content_hash: 'event-hash',
      last_changed_at: eventAt,
    })
    .where('id', '=', disruption.id)
    .execute()
  await db.updateTable('external_references').set({ last_seen_at: lastSeen }).execute()
  await db
    .updateTable('disruption_member_state')
    .set({ title: EVENT, description: EVENT, line_names: ['18'] })
    .execute()
  await db
    .insertInto('disruption_media')
    .values([
      {
        disruption_id: disruption.id,
        filename: 'skizze_1.png',
        source_url: 'https://example.invalid/skizze_1.png',
        bytes: Buffer.from([1, 2, 3]),
        content_type: 'image/png',
      },
      {
        disruption_id: disruption.id,
        filename: 'unrelated.png',
        source_url: 'https://example.invalid/unrelated.png',
        bytes: Buffer.from([4]),
        content_type: 'image/png',
      },
    ])
    .execute()

  const ref = await db.selectFrom('external_references').selectAll().executeTakeFirstOrThrow()
  return { disruption, firstRun, t0, cutAt, lastSeen, ref }
}

class RollbackSentinel extends Error {}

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
  await truncateDynamicTables()
})

describe('contamination report (ADR-0037)', () => {
  it('reports the line-18 history with its cut, members, planned public id and proposed move', async () => {
    const { disruption, firstRun, cutAt } = await seedContaminatedLine18()

    const [candidate, ...rest] = await db
      .transaction()
      .execute((trx) => findContaminatedDisruptions(trx, { providerId: 'wiener-linien' }))

    expect(rest).toHaveLength(0)
    expect(candidate!.publicId).toBe(disruption.public_id)
    expect(candidate!.plan.cut).toMatchObject({
      keepThroughVersion: 1,
      firstForeignVersion: 2,
      divergedAt: cutAt,
    })
    expect(candidate!.plan.segments.map((s) => s.causes)).toEqual([
      ['rescue'],
      ['police'],
      ['event'],
    ])
    expect(candidate!.versionsAfter.map((v) => v.versionNo)).toEqual([2, 3])
    expect(candidate!.members).toHaveLength(1)
    expect(candidate!.members[0]).toMatchObject({
      externalId: 'R3607-118',
      groupingKeyVersion: 'v2',
      presence: 'present',
    })
    expect(candidate!.proposedMoves).toEqual([{ externalId: 'R3607-118', basis: 'member-content' }])
    // Slug v3 (ADR-0051): line and day of the cut, the code is drawn again by the repair.
    expect(candidate!.plannedPublicId).toMatch(
      /^18-\d{4}-\d{2}-\d{2}-[23456789bcdfghjkmnpqrstvwxz]{5}$/,
    )
    expect(candidate!.lastImportRunBeforeCut?.id).toBe(Number(firstRun.id))
  })

  it('never writes', async () => {
    await seedContaminatedLine18()
    const before = await db
      .selectFrom('disruption_versions')
      .select(['id', 'disruption_id', 'version_no'])
      .orderBy('id')
      .execute()

    await db.transaction().execute(async (trx) => {
      await sql`SET TRANSACTION READ ONLY`.execute(trx)
      await findContaminatedDisruptions(trx, { providerId: 'wiener-linien' })
    })

    const after = await db
      .selectFrom('disruption_versions')
      .select(['id', 'disruption_id', 'version_no'])
      .orderBy('id')
      .execute()
    expect(after).toEqual(before)
  })
})

describe('rewindContaminatedDisruption --split-off (ADR-0037)', () => {
  async function splitOff() {
    return db.transaction().execute((trx) =>
      rewindContaminatedDisruption(trx, {
        publicId: seeded.disruption.public_id,
        keepThroughVersion: 1,
        retireExternalIds: ['R3607-118'],
        categoryId: 3,
        relatedLineNames: ['18'],
        splitOff: true,
      }),
    )
  }
  let seeded: Awaited<ReturnType<typeof seedContaminatedLine18>>

  beforeEach(async () => {
    seeded = await seedContaminatedLine18()
  })

  it('moves the later versions (ids kept) into a new disruption and ends the old one at the cut', async () => {
    const versionIdsBefore = await db
      .selectFrom('disruption_versions')
      .select(['id', 'version_no'])
      .where('disruption_id', '=', seeded.disruption.id)
      .orderBy('version_no')
      .execute()

    const result = await splitOff()
    const split = result.splitOff!
    expect(split.movedVersionNos).toEqual([2, 3])
    expect(split.newPublicId).toMatch(/^18-\d{4}-\d{2}-\d{2}-[23456789bcdfghjkmnpqrstvwxz]{5}$/)
    expect(split.newPublicId).not.toBe(seeded.disruption.public_id)
    expect(result.deletedVersionNos).toEqual([])

    const moved = await db
      .selectFrom('disruption_versions')
      .select(['id', 'version_no', 'title'])
      .where('disruption_id', '=', split.newDisruptionId)
      .orderBy('version_no')
      .execute()
    // Moved, not copied: the version ids (translation watermark, translation refs) are unchanged.
    expect(moved.map((v) => v.id)).toEqual(versionIdsBefore.slice(1).map((v) => v.id))
    expect(moved.map((v) => v.version_no)).toEqual([1, 2])
    expect(moved.map((v) => v.title)).toEqual([POLICE, EVENT])

    const old = await db
      .selectFrom('disruptions')
      .selectAll()
      .where('id', '=', seeded.disruption.id)
      .executeTakeFirstOrThrow()
    expect(old.title).toBe(RESCUE)
    expect(old.status).toBe('deleted')
    expect(old.deleted_at).toEqual(seeded.cutAt)
    const oldVersions = await db
      .selectFrom('disruption_versions')
      .select(['version_no', 'status', 'title'])
      .where('disruption_id', '=', old.id)
      .orderBy('version_no')
      .execute()
    expect(oldVersions).toEqual([
      { version_no: 1, status: 'active', title: RESCUE },
      { version_no: 2, status: 'deleted', title: RESCUE },
    ])

    const fresh = await db
      .selectFrom('disruptions')
      .selectAll()
      .where('id', '=', split.newDisruptionId)
      .executeTakeFirstOrThrow()
    expect(fresh.title).toBe(EVENT)
    expect(fresh.status).toBe('active')
    expect(fresh.first_seen_at).toEqual(seeded.cutAt)
  })

  it('cuts the member timelines at the first foreign version instead of copying them', async () => {
    const result = await splitOff()
    const split = result.splitOff!
    const refs = await db
      .selectFrom('external_references')
      .selectAll()
      .where('external_id', '=', 'R3607-118')
      .orderBy('id')
      .execute()
    expect(refs).toHaveLength(2)
    const [oldRef, newRef] = refs

    expect(Number(oldRef!.entity_id)).toBe(Number(seeded.disruption.id))
    expect(oldRef!.first_seen_at).toEqual(seeded.ref.first_seen_at)
    expect(oldRef!.retired_at).toEqual(seeded.cutAt)
    // The last import run before the cut, never later than the cut.
    const expectedLastSeen = Math.max(
      seeded.ref.first_seen_at.getTime(),
      seeded.firstRun.started_at.getTime(),
    )
    expect(oldRef!.last_seen_at.getTime()).toBe(expectedLastSeen)
    expect(oldRef!.last_seen_at.getTime()).toBeLessThan(seeded.cutAt.getTime())

    expect(Number(newRef!.entity_id)).toBe(split.newDisruptionId)
    expect(newRef!.first_seen_at).toEqual(seeded.cutAt)
    expect(newRef!.first_seen_at).not.toEqual(seeded.ref.first_seen_at)
    expect(newRef!.last_seen_at).toEqual(seeded.lastSeen)
    expect(newRef!.retired_at).toBeNull()
    expect(newRef!.grouping_key).toBe(seeded.ref.grouping_key)

    const states = await db
      .selectFrom('disruption_member_state')
      .selectAll()
      .where('external_reference_id', 'in', [oldRef!.id, newRef!.id])
      .execute()
    const oldState = states.find((s) => s.external_reference_id === oldRef!.id)!
    const newState = states.find((s) => s.external_reference_id === newRef!.id)!
    expect(oldState).toMatchObject({
      is_present: false,
      title: RESCUE,
      line_names: ['18'],
    })
    expect(Number(oldState.last_seen_import_run_id)).toBe(Number(seeded.firstRun.id))
    expect(oldState.missing_since_at).toEqual(seeded.cutAt)
    expect(newState).toMatchObject({ is_present: true, title: EVENT })

    expect(split.timelines).toEqual([
      expect.objectContaining({
        externalId: 'R3607-118',
        old: expect.objectContaining({
          lastSeenBasis: 'import-run-before-cut',
          retiredAt: seeded.cutAt,
        }),
        new: expect.objectContaining({ firstSeenAt: seeded.cutAt, lastSeenBasis: 'copied' }),
      }),
    ])
  })

  it('approximates the old last_seen_at from the kept version when no import run before the cut exists', async () => {
    await db
      .updateTable('disruption_versions')
      .set({ import_run_id: null })
      .where('version_no', '=', 2)
      .execute()
    const result = await splitOff()
    expect(result.splitOff!.timelines[0]!.old.lastSeenBasis).toBe('approximated-kept-version')
  })

  it('copies the media the moved versions reference, and only those', async () => {
    const result = await splitOff()
    const media = (
      await db
        .selectFrom('disruption_media')
        .select(['disruption_id', 'filename'])
        .orderBy('filename')
        .execute()
    ).map((row) => ({ ...row, disruption_id: Number(row.disruption_id) }))
    expect(result.splitOff!.copiedMediaFilenames).toEqual(['skizze_1.png'])
    expect(media).toContainEqual({
      disruption_id: result.splitOff!.newDisruptionId,
      filename: 'skizze_1.png',
    })
    expect(media).not.toContainEqual({
      disruption_id: result.splitOff!.newDisruptionId,
      filename: 'unrelated.png',
    })
  })

  it('is idempotent: a repeat run moves nothing and changes nothing', async () => {
    await splitOff()
    const snapshot = async () => ({
      disruptions: await db.selectFrom('disruptions').selectAll().orderBy('id').execute(),
      versions: await db.selectFrom('disruption_versions').selectAll().orderBy('id').execute(),
      refs: await db.selectFrom('external_references').selectAll().orderBy('id').execute(),
    })
    const before = await snapshot()

    const again = await splitOff()
    expect(again.splitOff).toBeNull()
    expect(await snapshot()).toEqual(before)
  })

  it('leaves the moved remainder for the next iteration, and the old disruption clean', async () => {
    const result = await splitOff()
    const candidates = await db
      .transaction()
      .execute((trx) => findContaminatedDisruptions(trx, { providerId: 'wiener-linien' }))
    expect(candidates.map((c) => c.disruptionId)).toEqual([result.splitOff!.newDisruptionId])
    expect(candidates[0]!.plan.cut?.keepThroughVersion).toBe(1)
  })

  it('rolls back completely in a dry run', async () => {
    const before = await db.selectFrom('disruption_versions').selectAll().orderBy('id').execute()
    await db
      .transaction()
      .execute(async (trx) => {
        await rewindContaminatedDisruption(trx, {
          publicId: seeded.disruption.public_id,
          keepThroughVersion: 1,
          retireExternalIds: ['R3607-118'],
          categoryId: 3,
          splitOff: true,
        })
        throw new RollbackSentinel()
      })
      .catch((error: unknown) => {
        if (!(error instanceof RollbackSentinel)) throw error
      })
    expect(await db.selectFrom('disruption_versions').selectAll().orderBy('id').execute()).toEqual(
      before,
    )
    expect(await db.selectFrom('disruptions').select('id').execute()).toHaveLength(1)
  })
})

describe('grouping key v2 backfill (ADR-0037)', () => {
  it('rewrites every disruption, and a member only when its key proves it carried the same text', async () => {
    await runImport(
      buildDisruptionsFeed([
        { name: 'R10-125', title: 'Gleisbauarbeiten', description: 'Ersatzverkehr' },
      ]),
    )
    const disruption = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
    const legacy = computeLegacyGroupingKey({
      categoryId: disruption.category_id,
      priority: 1,
      owner: 'wienerlinien',
      title: disruption.title,
      description: disruption.description,
      deleted: false,
    })
    await db.updateTable('disruptions').set({ grouping_key: legacy }).execute()
    await db.updateTable('external_references').set({ grouping_key: legacy }).execute()
    await db
      .insertInto('external_references')
      .values({
        entity_type: 'disruption',
        entity_id: disruption.id,
        provider_id: 'wiener-linien',
        external_id: 'R11-125',
        grouping_key: 'otherlegacyhash',
      })
      .execute()

    const result = await db.transaction().execute((trx) => backfillGroupingKeysV2(trx))
    expect(result).toMatchObject({
      disruptionsScanned: 1,
      disruptionsUpdated: 1,
      disruptionsLegacyMismatch: 0,
      referencesUpdated: 1,
      referencesRemainingLegacy: 1,
    })

    const row = await db.selectFrom('disruptions').select('grouping_key').executeTakeFirstOrThrow()
    expect(row.grouping_key.startsWith('v2:')).toBe(true)
    const refs = await db
      .selectFrom('external_references')
      .select(['external_id', 'grouping_key'])
      .orderBy('external_id')
      .execute()
    expect(refs).toEqual([
      { external_id: 'R10-125', grouping_key: row.grouping_key },
      { external_id: 'R11-125', grouping_key: 'otherlegacyhash' },
    ])

    const again = await db.transaction().execute((trx) => backfillGroupingKeysV2(trx))
    expect(again).toMatchObject({
      disruptionsUpdated: 0,
      disruptionsAlreadyV2: 1,
      referencesUpdated: 0,
    })
  })
})

/** Records the bind-parameter count of every query that runs through it (issue #27). */
class ParameterCountPlugin implements KyselyPlugin {
  readonly counts: number[] = []
  readonly #compiler = new PostgresQueryCompiler()

  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    this.counts.push(this.#compiler.compileQuery(args.node, args.queryId).parameters.length)
    return args.node
  }

  transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return Promise.resolve(args.result)
  }
}

async function seedManyDisruptions(count: number): Promise<void> {
  await runImport(buildDisruptionsFeed([{ name: 'seed', title: 'Gleisbauarbeiten' }]))
  const template = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
  await sql`
    INSERT INTO disruptions (public_id, provider_id, operator_id, category_id, kind, classifier_version,
      is_news, is_stop_change, title, description, description_html, content_hash, grouping_key)
    SELECT 'bulk-' || n, 'wiener-linien', ${template.operator_id}, ${template.category_id}, 'disruption', 1,
      false, false, 'Züge halten', 'x', 'x', 'h' || n, 'legacy' || n
    FROM generate_series(1, ${count}) AS n
  `.execute(db)
  await sql`
    INSERT INTO external_references (entity_type, entity_id, provider_id, external_id, grouping_key)
    SELECT 'disruption', d.id, 'wiener-linien', d.public_id || suffix, 'v2:' || d.public_id || suffix
    FROM disruptions d CROSS JOIN (VALUES ('-a'), ('-b')) AS s(suffix)
    WHERE d.public_id LIKE 'bulk-%'
  `.execute(db)
  await sql`
    INSERT INTO disruption_versions (disruption_id, version_no, content_hash, title, description, description_html, status)
    SELECT id, 1, content_hash, title, description, description_html, 'active'
    FROM disruptions WHERE public_id LIKE 'bulk-%'
  `.execute(db)
}

describe('issue #27 regression: bind parameters do not grow with the data size', () => {
  async function maxParameters(count: number): Promise<number[]> {
    await truncateDynamicTables()
    await seedManyDisruptions(count)
    const results: number[] = []
    for (const scan of [
      (trx: Transaction<DB>) => findDivergedGroups(trx, { providerId: 'wiener-linien' }),
      (trx: Transaction<DB>) =>
        findContaminatedDisruptions(trx, { providerId: 'wiener-linien', batchSize: 7 }),
      (trx: Transaction<DB>) => backfillGroupingKeysV2(trx, { batchSize: 7 }),
    ]) {
      const plugin = new ParameterCountPlugin()
      await db
        .withPlugin(plugin)
        .transaction()
        .execute(async (trx) => {
          await scan(trx)
          throw new RollbackSentinel()
        })
        .catch((error: unknown) => {
          if (!(error instanceof RollbackSentinel)) throw error
        })
      results.push(Math.max(...plugin.counts))
    }
    return results
  }

  it('uses the same maximum parameter count for 3 and for 30 disruptions', async () => {
    const small = await maxParameters(3)
    const large = await maxParameters(30)
    expect(large).toEqual(small)
  })
})

describe.skipIf(process.env.RUN_SCALE_TESTS !== '1')(
  'issue #27 scale test (RUN_SCALE_TESTS=1)',
  () => {
    it(
      'scans more disruptions than PostgreSQL has bind parameters',
      { timeout: 300_000 },
      async () => {
        await seedManyDisruptions(70_000)
        const reports = await db
          .transaction()
          .execute((trx) => findDivergedGroups(trx, { providerId: 'wiener-linien' }))
        expect(reports.length).toBeGreaterThanOrEqual(70_000)
      },
    )
  },
)

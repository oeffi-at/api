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

import {
  findDivergedGroups,
  insertSplitDisruption,
} from '../../src/modules/disruptions/disruptions-repository.js'
import { validateDisruptionsFeed } from '../../src/modules/disruptions/domain/feed-validator.js'
import { normalizeEntry } from '../../src/modules/disruptions/normalizer.js'
import { runWienerLinienImportJob } from '../../src/jobs/run-wiener-linien-import.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { mapDisruptionsFeed } from '../../src/providers/wiener-linien/mapping.js'
import { WienerLinienDisruptionProvider } from '../../src/providers/wiener-linien/wl-client.js'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch.js'
import { loadTestConfig } from './helpers/test-config.js'
import { buildDisruptionsFeed } from './helpers/wl-feed-fixtures.js'

/**
 * Covers ADR-0029's one-off backfill for disruption groups that diverged
 * (ADR-0028) before the live per-tick kill-group check could ever run for
 * them — findDivergedGroups' status classification, and insertSplitDisruption
 * (the same split mechanism the live path uses) leaving already-existing
 * version history untouched.
 *
 * Seeds extra `external_references` rows directly, mirroring
 * duplicate-consolidation.integration.test.ts's approach — a real WL import
 * creates one honest disruption first, then the test attaches additional
 * members by hand the way a pre-existing, already-diverged group would
 * actually look in the database.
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

const FEED_ENTRY = { name: 'I20260909-0007', title: 'Gleisbauarbeiten' }

async function truncateDynamicTables(): Promise<void> {
  await sql`TRUNCATE TABLE disruption_media, disruption_versions, disruption_impacts, external_references, disruptions, lines, import_runs, source_status RESTART IDENTITY CASCADE`.execute(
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

/** Attaches one more ExternalReference to an already-imported disruption, exactly how a pre-existing, already-grouped member looks in the database. */
async function addMember(
  disruptionId: number,
  externalId: string,
  groupingKey: string | null,
): Promise<void> {
  await db
    .insertInto('external_references')
    .values({
      entity_type: 'disruption',
      entity_id: disruptionId,
      provider_id: 'wiener-linien',
      external_id: externalId,
      grouping_key: groupingKey,
    })
    .execute()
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

describe('findDivergedGroups (ADR-0029)', () => {
  it('reports unresolved-members rather than ok when a cold member has no persisted grouping_key', async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    const disruption = await db
      .selectFrom('disruptions')
      .select(['id', 'public_id'])
      .executeTakeFirstOrThrow()

    await addMember(disruption.id, 'R2359-125', null)

    const reports = await db
      .transaction()
      .execute((trx) => findDivergedGroups(trx, { providerId: 'wiener-linien' }))

    const report = reports.find((r) => r.disruptionId === disruption.id)
    expect(report?.status).toBe('unresolved-members')
    expect(report?.unresolvedExternalIds).toEqual(['R2359-125'])
  })

  it('excludes a retired member from the group, so a group that is otherwise ok is never reported as diverged (ADR-0024 follow-up)', async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    const disruption = await db
      .selectFrom('disruptions')
      .select(['id', 'grouping_key'])
      .executeTakeFirstOrThrow()

    // A second, live member sharing the disruption's own real, current
    // grouping_key — this pair alone is genuinely 'ok'.
    await addMember(disruption.id, 'R2359-125', disruption.grouping_key)

    // A third row that would look diverged (a different, stale grouping_key)
    // but is already retired — retireExternalReference (ADR-0024) never
    // changes entity_id, so this row still joins to the same disruption here
    // unless findDivergedGroups excludes retired rows.
    await db
      .insertInto('external_references')
      .values({
        entity_type: 'disruption',
        entity_id: disruption.id,
        provider_id: 'wiener-linien',
        external_id: 'R9999-125',
        grouping_key: 'stale-unrelated-key',
        retired_at: new Date(),
      })
      .execute()

    const reports = await db
      .transaction()
      .execute((trx) => findDivergedGroups(trx, { providerId: 'wiener-linien' }))
    const report = reports.find((r) => r.disruptionId === disruption.id)

    expect(report?.status).toBe('ok')
    expect(report?.members.map((m) => m.externalId).sort()).toEqual(
      [FEED_ENTRY.name, 'R2359-125'].sort(),
    )
  })

  it('never masks a cold member behind the shared last-writer-wins grouping_key — regression for the poisoned fallback', async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    const disruption = await db
      .selectFrom('disruptions')
      .select(['id', 'public_id', 'grouping_key'])
      .executeTakeFirstOrThrow()

    // Before the fix, a null-key member fell back to exactly this shared
    // column — which, since it was just written by the import above, could
    // make an unrelated cold member look identical to it.
    await addMember(disruption.id, 'R2359-125', null)

    const reports = await db
      .transaction()
      .execute((trx) => findDivergedGroups(trx, { providerId: 'wiener-linien' }))
    const report = reports.find((r) => r.disruptionId === disruption.id)

    // Never silently 'ok' — the cold member's real status is unknown, not
    // confirmed-matching.
    expect(report?.status).not.toBe('ok')
    expect(report?.status).toBe('unresolved-members')
  })

  it('detects real divergence between members with distinct, known persisted keys', async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    const disruption = await db.selectFrom('disruptions').select(['id']).executeTakeFirstOrThrow()

    // ADR-0037: keys in the current (v2) format — the imported member has one too.
    await addMember(disruption.id, 'R2359-125', 'v2:ersatzbus-key')
    await addMember(disruption.id, 'R2373-125', 'v2:gleisbau-key')

    const reports = await db
      .transaction()
      .execute((trx) => findDivergedGroups(trx, { providerId: 'wiener-linien' }))
    const report = reports.find((r) => r.disruptionId === disruption.id)

    expect(report?.status).toBe('diverged-detected')
    expect(report?.unresolvedExternalIds).toEqual([])
    expect(report?.legacyKeyExternalIds).toEqual([])
  })

  it('reports members with a pre-v2 key explicitly instead of comparing them or treating them as unknown (ADR-0037)', async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    const disruption = await db.selectFrom('disruptions').select(['id']).executeTakeFirstOrThrow()

    // A legacy key hashes the same text differently — comparing it with the
    // imported member's v2 key would fake a divergence.
    await addMember(disruption.id, 'R2359-125', 'a3f1legacyhash')

    const reports = await db
      .transaction()
      .execute((trx) => findDivergedGroups(trx, { providerId: 'wiener-linien' }))
    const report = reports.find((r) => r.disruptionId === disruption.id)

    expect(report?.status).toBe('legacy-keys')
    expect(report?.legacyKeyExternalIds).toEqual(['R2359-125'])
    expect(report?.unresolvedExternalIds).toEqual([])
  })

  it('reports insufficient-data when no member of a multi-member group has a known key', async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    const disruption = await db.selectFrom('disruptions').select(['id']).executeTakeFirstOrThrow()

    // Simulate a group where not even the "original" member ever reimported
    // since the migration — its own key is unknown too.
    await db
      .updateTable('external_references')
      .set({ grouping_key: null })
      .where('entity_id', '=', disruption.id)
      .execute()
    await addMember(disruption.id, 'R2359-125', null)

    const reports = await db
      .transaction()
      .execute((trx) => findDivergedGroups(trx, { providerId: 'wiener-linien' }))
    const report = reports.find((r) => r.disruptionId === disruption.id)

    expect(report?.status).toBe('insufficient-data')
    expect(report?.unresolvedExternalIds.sort()).toEqual(['I20260909-0007', 'R2359-125'])
  })

  it('scopes to a single disruption via onlyPublicId', async () => {
    await runImport(
      fetchForFeed(
        buildDisruptionsFeed([FEED_ENTRY, { name: 'other-1', title: 'Andere Stoerung' }]),
      ),
    )
    const [target, other] = await db
      .selectFrom('disruptions')
      .select(['id', 'public_id'])
      .orderBy('id')
      .execute()
    if (!target || !other) throw new Error('expected two seeded disruptions')

    await addMember(target.id, 'R2359-125', 'ersatzbus-key')
    await addMember(other.id, 'R9999-125', 'unrelated-key')

    const reports = await db
      .transaction()
      .execute((trx) =>
        findDivergedGroups(trx, { providerId: 'wiener-linien', onlyPublicId: target.public_id }),
      )

    expect(reports).toHaveLength(1)
    expect(reports[0]?.disruptionId).toBe(target.id)
  })
})

describe('insertSplitDisruption (ADR-0029)', () => {
  it('creates a brand-new disruption with its own version history, leaving the old one untouched', async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    const original = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
    const originalVersionsBefore = await db
      .selectFrom('disruption_versions')
      .selectAll()
      .where('disruption_id', '=', original.id)
      .execute()
    expect(originalVersionsBefore).toHaveLength(1)

    const normalized = normalizeEntry(
      {
        externalId: 'R2359-125',
        title: 'Schienenersatzverkehr',
        descriptionHtml: 'Ersatzbus eingerichtet',
        categoryId: original.category_id,
        startTimeSeconds: null,
        endTimeSeconds: null,
        resumeTimeSeconds: null,
        relatedLineNames: [],
        elevatorAttributes: null,
        providerMeta: {},
      },
      { providerId: 'wiener-linien', operatorId: original.operator_id, mediaUrlPrefix: null },
    )

    const { disruptionId: newId } = await db.transaction().execute((trx) =>
      insertSplitDisruption(trx, {
        entries: [{ normalized }],
        lineIdByName: new Map(),
        importRunId: null,
      }),
    )

    expect(newId).not.toBe(original.id)

    const newDisruption = await db
      .selectFrom('disruptions')
      .selectAll()
      .where('id', '=', newId)
      .executeTakeFirstOrThrow()
    expect(newDisruption.public_id).not.toBe(original.public_id)
    expect(newDisruption.title).toBe('Schienenersatzverkehr')

    const newVersions = await db
      .selectFrom('disruption_versions')
      .selectAll()
      .where('disruption_id', '=', newId)
      .execute()
    expect(newVersions).toHaveLength(1)
    expect(newVersions[0]?.version_no).toBe(1)
    expect(newVersions[0]?.import_run_id).toBeNull()

    const newRef = await db
      .selectFrom('external_references')
      .selectAll()
      .where('external_id', '=', 'R2359-125')
      .executeTakeFirstOrThrow()
    expect(newRef.entity_id).toBe(newId)

    // The old disruption's own history must be completely unaffected — no
    // retroactive rewriting, per ADR-0028/0029.
    const originalVersionsAfter = await db
      .selectFrom('disruption_versions')
      .selectAll()
      .where('disruption_id', '=', original.id)
      .execute()
    expect(originalVersionsAfter).toEqual(originalVersionsBefore)
    const originalAfter = await db
      .selectFrom('disruptions')
      .selectAll()
      .where('id', '=', original.id)
      .executeTakeFirstOrThrow()
    expect(originalAfter).toEqual(original)
  })
})

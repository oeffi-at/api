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

import { rewindContaminatedDisruption } from '../../src/modules/disruptions/disruptions-repository.js'
import { validateDisruptionsFeed } from '../../src/modules/disruptions/domain/feed-validator.js'
import { normalizeEntry } from '../../src/modules/disruptions/normalizer.js'
import { runWienerLinienImportJob } from '../../src/jobs/run-wiener-linien-import.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { mapDisruptionsFeed } from '../../src/providers/wiener-linien/mapping.js'
import { WienerLinienDisruptionProvider } from '../../src/providers/wiener-linien/wl-client.js'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch.js'
import { loadTestConfig } from './helpers/test-config.js'
import { buildDisruptionsFeed, buildEmptyDisruptionsFeed } from './helpers/wl-feed-fixtures.js'

/**
 * Covers the ADR-0024 follow-up one-off repair for a Disruption that
 * already accumulated multiple unrelated real-world events under one
 * external_id before the continuity check existed (see disruptions-
 * repository.ts's rewindContaminatedDisruption doc). Simulates the
 * pre-fix contamination shape directly (extra disruption_versions rows +
 * a second external_references member), mirroring group-split-repair.
 * integration.test.ts's approach — a real WL import creates one honest
 * disruption first, then the test attaches the contamination by hand.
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

const FEED_ENTRY = { name: 'R521-0', title: 'Gleisbauarbeiten' }

class RollbackSentinel extends Error {}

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

/** Simulates a later, contaminating import tick overwriting the live row (the pre-ADR-0024 bug) plus the spurious version history it left behind. */
async function contaminate(disruptionId: number): Promise<void> {
  await db
    .updateTable('disruptions')
    .set({
      title: 'Veranstaltung',
      description: 'Kontaminierter Inhalt',
      description_html: 'Kontaminierter Inhalt',
      content_hash: 'fake-contaminated-hash',
    })
    .where('id', '=', disruptionId)
    .execute()
  await db
    .insertInto('disruption_versions')
    .values([
      {
        disruption_id: disruptionId,
        version_no: 2,
        content_hash: 'fake-v2-hash',
        title: 'Fahrtbehinderung / Verkehrsunfall',
        description: 'Verkehrsunfall',
        description_html: 'Verkehrsunfall',
        status: 'active',
      },
      {
        disruption_id: disruptionId,
        version_no: 3,
        content_hash: 'fake-contaminated-hash',
        title: 'Veranstaltung',
        description: 'Kontaminierter Inhalt',
        description_html: 'Kontaminierter Inhalt',
        status: 'active',
      },
    ])
    .execute()
  await db
    .insertInto('external_references')
    .values({
      entity_type: 'disruption',
      entity_id: disruptionId,
      provider_id: 'wiener-linien',
      external_id: 'R147-0',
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

describe('rewindContaminatedDisruption (ADR-0024 follow-up)', () => {
  it('rewinds content to the kept version, deletes the contaminated versions, and retires only the named external ids', async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    const disruption = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
    await contaminate(disruption.id)

    const result = await db.transaction().execute((trx) =>
      rewindContaminatedDisruption(trx, {
        publicId: disruption.public_id,
        keepThroughVersion: 1,
        retireExternalIds: ['R147-0'],
        categoryId: disruption.category_id,
      }),
    )

    expect(result.deletedVersionNos).toEqual([2, 3])
    expect(result.keptVersionNo).toBe(1)
    expect(result.contentChanged).toBe(true)

    const versions = await db
      .selectFrom('disruption_versions')
      .selectAll()
      .where('disruption_id', '=', disruption.id)
      .execute()
    expect(versions).toHaveLength(1)
    expect(versions[0]?.version_no).toBe(1)

    const rewound = await db
      .selectFrom('disruptions')
      .selectAll()
      .where('id', '=', disruption.id)
      .executeTakeFirstOrThrow()
    expect(rewound.title).toBe('Gleisbauarbeiten')
    expect(rewound.category_id).toBe(disruption.category_id)

    // The stored content_hash must match what normalizing the kept
    // version's own content independently produces — not just "some
    // non-null hash". Uses version 1's own stored fields (untouched by
    // contaminate(), which only ever adds versions 2/3) rather than
    // assuming a start time — buildDisruptionsFeed always sets one.
    const keptVersionRow = versions[0]!
    const expected = normalizeEntry(
      {
        externalId: 'R147-0',
        title: keptVersionRow.title,
        descriptionHtml: keptVersionRow.description_html,
        categoryId: disruption.category_id,
        startTimeSeconds: keptVersionRow.start_time
          ? Math.floor(keptVersionRow.start_time.getTime() / 1000)
          : null,
        endTimeSeconds: keptVersionRow.end_time
          ? Math.floor(keptVersionRow.end_time.getTime() / 1000)
          : null,
        resumeTimeSeconds: keptVersionRow.resume_time
          ? Math.floor(keptVersionRow.resume_time.getTime() / 1000)
          : null,
        relatedLineNames: [],
        elevatorAttributes: null,
        providerMeta: {},
      },
      { providerId: 'wiener-linien', operatorId: disruption.operator_id, mediaUrlPrefix: null },
    )
    expect(rewound.content_hash).toBe(expected.contentHash)

    // Refs are retired, never deleted.
    const refs = await db
      .selectFrom('external_references')
      .select(['external_id', 'entity_id', 'retired_at'])
      .execute()
    expect(refs).toHaveLength(2)
    expect(refs.find((r) => r.external_id === 'R147-0')?.retired_at).not.toBeNull()
    expect(refs.find((r) => r.external_id === 'R147-0')?.entity_id).toBe(disruption.id)
    expect(refs.find((r) => r.external_id === FEED_ENTRY.name)?.retired_at).toBeNull()
  })

  it('makes no database changes when the transaction is rolled back (dry run)', async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    const disruption = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
    await contaminate(disruption.id)

    const before = {
      disruption: await db
        .selectFrom('disruptions')
        .selectAll()
        .where('id', '=', disruption.id)
        .executeTakeFirstOrThrow(),
      versions: await db
        .selectFrom('disruption_versions')
        .selectAll()
        .where('disruption_id', '=', disruption.id)
        .execute(),
      refs: await db.selectFrom('external_references').selectAll().execute(),
    }

    await db
      .transaction()
      .execute(async (trx) => {
        await rewindContaminatedDisruption(trx, {
          publicId: disruption.public_id,
          keepThroughVersion: 1,
          retireExternalIds: ['R147-0'],
          categoryId: disruption.category_id,
        })
        throw new RollbackSentinel()
      })
      .catch((error: unknown) => {
        if (!(error instanceof RollbackSentinel)) throw error
      })

    const after = {
      disruption: await db
        .selectFrom('disruptions')
        .selectAll()
        .where('id', '=', disruption.id)
        .executeTakeFirstOrThrow(),
      versions: await db
        .selectFrom('disruption_versions')
        .selectAll()
        .where('disruption_id', '=', disruption.id)
        .execute(),
      refs: await db.selectFrom('external_references').selectAll().execute(),
    }
    expect(after).toEqual(before)
  })

  it('is idempotent: a second identical call is a safe no-op', async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    const disruption = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
    await contaminate(disruption.id)

    const params = {
      publicId: disruption.public_id,
      keepThroughVersion: 1,
      retireExternalIds: ['R147-0'],
      categoryId: disruption.category_id,
    }
    await db.transaction().execute((trx) => rewindContaminatedDisruption(trx, params))

    const afterFirst = {
      disruption: await db
        .selectFrom('disruptions')
        .selectAll()
        .where('id', '=', disruption.id)
        .executeTakeFirstOrThrow(),
      versions: await db
        .selectFrom('disruption_versions')
        .selectAll()
        .where('disruption_id', '=', disruption.id)
        .execute(),
      refs: await db.selectFrom('external_references').selectAll().execute(),
    }

    await expect(
      db.transaction().execute((trx) => rewindContaminatedDisruption(trx, params)),
    ).resolves.toMatchObject({ deletedVersionNos: [], contentChanged: false })

    const afterSecond = {
      disruption: await db
        .selectFrom('disruptions')
        .selectAll()
        .where('id', '=', disruption.id)
        .executeTakeFirstOrThrow(),
      versions: await db
        .selectFrom('disruption_versions')
        .selectAll()
        .where('disruption_id', '=', disruption.id)
        .execute(),
      refs: await db.selectFrom('external_references').selectAll().execute(),
    }
    expect(afterSecond).toEqual(afterFirst)
  })

  it('preserves a disruption that the regular importer has already concluded', async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    const disruption = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
    await contaminate(disruption.id)
    const deletedAt = new Date('2026-09-18T12:00:00.000Z')
    await db
      .updateTable('disruptions')
      .set({ status: 'deleted', deleted_at: deletedAt })
      .where('id', '=', disruption.id)
      .execute()

    const params = {
      publicId: disruption.public_id,
      keepThroughVersion: 1,
      retireExternalIds: ['R147-0'],
      categoryId: disruption.category_id,
    }
    const first = await db.transaction().execute((trx) => rewindContaminatedDisruption(trx, params))

    const rewound = await db
      .selectFrom('disruptions')
      .selectAll()
      .where('id', '=', disruption.id)
      .executeTakeFirstOrThrow()
    expect(first.contentChanged).toBe(true)
    expect(rewound.status).toBe('deleted')
    expect(rewound.deleted_at).toEqual(deletedAt)

    // The preserved deleted status is part of content_hash. A repeat must
    // consequently remain a no-op rather than toggling the hash or lifecycle.
    await expect(
      db.transaction().execute((trx) => rewindContaminatedDisruption(trx, params)),
    ).resolves.toMatchObject({ contentChanged: false, deletedVersionNos: [] })
  })

  it('restores a deleted lifecycle status from the kept version when the current row was left active by contamination (real-world case: a concluded event later contaminated by an unrelated active one)', async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    const disruption = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
    await contaminate(disruption.id)

    // Simulate the real-world shape: version 1 (the one being kept) was
    // itself a genuine termination — a disruption_versions row with
    // status: 'deleted' — even though the row's current, contaminated
    // status (and the contaminating v2/v3) are 'active'.
    await db
      .updateTable('disruption_versions')
      .set({ status: 'deleted' })
      .where('disruption_id', '=', disruption.id)
      .where('version_no', '=', 1)
      .execute()
    const keptVersionBefore = await db
      .selectFrom('disruption_versions')
      .selectAll()
      .where('disruption_id', '=', disruption.id)
      .where('version_no', '=', 1)
      .executeTakeFirstOrThrow()

    const params = {
      publicId: disruption.public_id,
      keepThroughVersion: 1,
      retireExternalIds: ['R147-0'],
      categoryId: disruption.category_id,
    }
    const first = await db.transaction().execute((trx) => rewindContaminatedDisruption(trx, params))

    const rewound = await db
      .selectFrom('disruptions')
      .selectAll()
      .where('id', '=', disruption.id)
      .executeTakeFirstOrThrow()
    expect(first.contentChanged).toBe(true)
    expect(rewound.status).toBe('deleted')
    expect(rewound.deleted_at).toEqual(keptVersionBefore.valid_from)
    expect(rewound.last_changed_at).toEqual(keptVersionBefore.valid_from)

    // Idempotent: re-running must not toggle it back to active.
    await expect(
      db.transaction().execute((trx) => rewindContaminatedDisruption(trx, params)),
    ).resolves.toMatchObject({ contentChanged: false, deletedVersionNos: [] })
    const rewoundAgain = await db
      .selectFrom('disruptions')
      .selectAll()
      .where('id', '=', disruption.id)
      .executeTakeFirstOrThrow()
    expect(rewoundAgain.status).toBe('deleted')
    expect(rewoundAgain.deleted_at).toEqual(keptVersionBefore.valid_from)
  })

  it('rebuilds a matching deleted version snapshot when rewinding past a real termination (the version DELETE must not silently strip the real deleted version)', async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    const disruption = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()

    // A real deletion-guarded termination, not a hand-crafted UPDATE: the
    // entry vanishes from the feed, the regular importer's deletion guard
    // (small dataset, within the absolute threshold) calls the unexported
    // terminateDisruption() internally, which both flips disruptions.status
    // to 'deleted' AND inserts a genuine v2 disruption_versions row
    // recording that termination. Two accepted misses, ADR-0035's
    // two-snapshot rule.
    await runImport(fetchForFeed(buildEmptyDisruptionsFeed()))
    await runImport(fetchForFeed(buildEmptyDisruptionsFeed()))

    const terminated = await db
      .selectFrom('disruptions')
      .selectAll()
      .where('id', '=', disruption.id)
      .executeTakeFirstOrThrow()
    expect(terminated.status).toBe('deleted')
    expect(terminated.deleted_at).not.toBeNull()

    const versionsBeforeRewind = await db
      .selectFrom('disruption_versions')
      .selectAll()
      .where('disruption_id', '=', disruption.id)
      .execute()
    expect(versionsBeforeRewind).toHaveLength(2)

    const result = await db.transaction().execute((trx) =>
      rewindContaminatedDisruption(trx, {
        publicId: disruption.public_id,
        keepThroughVersion: 1,
        retireExternalIds: [],
        categoryId: disruption.category_id,
      }),
    )

    const rewound = await db
      .selectFrom('disruptions')
      .selectAll()
      .where('id', '=', disruption.id)
      .executeTakeFirstOrThrow()
    expect(rewound.status).toBe('deleted')
    expect(rewound.deleted_at).toEqual(terminated.deleted_at)

    // The version history's own last entry must agree with the row: before
    // the fix, the DELETE step stripped the real v2 'deleted' row wholesale
    // with nothing to replace it, leaving version 1 (status 'active') as
    // the last entry even though disruptions.status was 'deleted'.
    const versionsAfterRewind = await db
      .selectFrom('disruption_versions')
      .selectAll()
      .where('disruption_id', '=', disruption.id)
      .orderBy('version_no')
      .execute()
    expect(versionsAfterRewind).toHaveLength(2)
    expect(versionsAfterRewind[0]?.version_no).toBe(1)
    expect(versionsAfterRewind[0]?.status).toBe('active')
    const lastVersion = versionsAfterRewind[1]!
    expect(lastVersion.version_no).toBe(2)
    expect(lastVersion.status).toBe('deleted')
    // Content matches the restored (v1) content, not necessarily whatever
    // the real terminated version happened to contain — in this scenario
    // the two coincide (nothing changed between v1 and the termination).
    expect(lastVersion.title).toBe(FEED_ENTRY.title)
    expect(lastVersion.content_hash).toBe(rewound.content_hash)
    // Reflects the real historical termination moment, not a fresh "now"
    // from the repair itself — a rewind run later (even much later) must
    // not make it look like the termination just happened. A tight but
    // non-zero tolerance: terminateDisruption itself sets disruptions.
    // deleted_at from an application-side clock read but leaves
    // disruption_versions.valid_from to the column's DB-side default,
    // two independent clock reads a couple of milliseconds apart even
    // before this rewind ever runs — exact equality would be flaky.
    expect(
      Math.abs(lastVersion.valid_from.getTime() - terminated.deleted_at!.getTime()),
    ).toBeLessThan(1000)

    expect(result.contentChanged).toBe(false)

    // Idempotent: a repeat call must not delete-and-reinsert the snapshot
    // it just built.
    await expect(
      db.transaction().execute((trx) =>
        rewindContaminatedDisruption(trx, {
          publicId: disruption.public_id,
          keepThroughVersion: 1,
          retireExternalIds: [],
          categoryId: disruption.category_id,
        }),
      ),
    ).resolves.toMatchObject({ contentChanged: false, deletedVersionNos: [] })
    const versionsAfterSecondRewind = await db
      .selectFrom('disruption_versions')
      .selectAll()
      .where('disruption_id', '=', disruption.id)
      .execute()
    expect(versionsAfterSecondRewind).toHaveLength(2)
  })

  it('rejects an external id that was never a member of the target disruption', async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    const disruption = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
    await contaminate(disruption.id)

    await expect(
      db.transaction().execute((trx) =>
        rewindContaminatedDisruption(trx, {
          publicId: disruption.public_id,
          keepThroughVersion: 1,
          retireExternalIds: ['not-a-member'],
          categoryId: disruption.category_id,
        }),
      ),
    ).rejects.toThrow('"not-a-member" is not (and was never) a member')
  })

  it('rejects a --keep-through-version beyond the disruption latest version', async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    const disruption = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
    await contaminate(disruption.id)

    await expect(
      db.transaction().execute((trx) =>
        rewindContaminatedDisruption(trx, {
          publicId: disruption.public_id,
          keepThroughVersion: 99,
          retireExternalIds: ['R147-0'],
          categoryId: disruption.category_id,
        }),
      ),
    ).rejects.toThrow('no version 99 found')
  })

  it("never touches another disruption's active mapping when a retired external id was later reassigned", async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    const disruption = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
    await contaminate(disruption.id)

    await db.transaction().execute((trx) =>
      rewindContaminatedDisruption(trx, {
        publicId: disruption.public_id,
        keepThroughVersion: 1,
        retireExternalIds: ['R147-0'],
        categoryId: disruption.category_id,
      }),
    )

    // Simulate a later, independent import tick reassigning the now-retired
    // "R147-0" external id to a brand-new, unrelated disruption — exactly
    // what ADR-0024's own continuity/retirement mechanism does going
    // forward.
    const otherDisruption = await db
      .insertInto('disruptions')
      .values({
        public_id: 'other-disruption',
        provider_id: disruption.provider_id,
        operator_id: disruption.operator_id,
        category_id: disruption.category_id,
        kind: disruption.kind,
        classifier_version: disruption.classifier_version,
        is_news: disruption.is_news,
        is_stop_change: disruption.is_stop_change,
        status: 'active',
        title: 'Unrelated event',
        description: 'Unrelated event',
        description_html: 'Unrelated event',
        content_hash: 'other-disruption-hash',
        grouping_key: 'other-disruption-key',
        first_seen_at: new Date(),
        last_changed_at: new Date(),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await db
      .insertInto('external_references')
      .values({
        entity_type: 'disruption',
        entity_id: otherDisruption.id,
        provider_id: 'wiener-linien',
        external_id: 'R147-0',
      })
      .execute()

    // Re-running the same repair (e.g. re-applied by mistake, or as part of
    // a scripted replay) must be a no-op for the id it no longer owns —
    // never retiring the other disruption's now-legitimate, active mapping.
    await db.transaction().execute((trx) =>
      rewindContaminatedDisruption(trx, {
        publicId: disruption.public_id,
        keepThroughVersion: 1,
        retireExternalIds: ['R147-0'],
        categoryId: disruption.category_id,
      }),
    )

    const otherRef = await db
      .selectFrom('external_references')
      .select(['retired_at'])
      .where('entity_id', '=', otherDisruption.id)
      .where('external_id', '=', 'R147-0')
      .executeTakeFirstOrThrow()
    expect(otherRef.retired_at).toBeNull()
  })

  it('with an explicit empty --related-lines, clears stale line impacts left by the contaminating event', async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    const disruption = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
    await contaminate(disruption.id)

    const impactsBefore = await db
      .selectFrom('disruption_impacts')
      .selectAll()
      .where('disruption_id', '=', disruption.id)
      .execute()
    expect(impactsBefore.length).toBeGreaterThan(0)

    await db.transaction().execute((trx) =>
      rewindContaminatedDisruption(trx, {
        publicId: disruption.public_id,
        keepThroughVersion: 1,
        retireExternalIds: ['R147-0'],
        categoryId: disruption.category_id,
        relatedLineNames: [],
      }),
    )

    const impactsAfter = await db
      .selectFrom('disruption_impacts')
      .selectAll()
      .where('disruption_id', '=', disruption.id)
      .execute()
    expect(impactsAfter).toHaveLength(0)
  })

  it('omitting --related-lines leaves existing (possibly stale) line impacts untouched', async () => {
    await runImport(fetchForFeed(buildDisruptionsFeed([FEED_ENTRY])))
    const disruption = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
    await contaminate(disruption.id)

    const impactsBefore = await db
      .selectFrom('disruption_impacts')
      .selectAll()
      .where('disruption_id', '=', disruption.id)
      .execute()
    expect(impactsBefore.length).toBeGreaterThan(0)

    await db.transaction().execute((trx) =>
      rewindContaminatedDisruption(trx, {
        publicId: disruption.public_id,
        keepThroughVersion: 1,
        retireExternalIds: ['R147-0'],
        categoryId: disruption.category_id,
      }),
    )

    const impactsAfter = await db
      .selectFrom('disruption_impacts')
      .selectAll()
      .where('disruption_id', '=', disruption.id)
      .execute()
    expect(impactsAfter).toEqual(impactsBefore)
  })
})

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

import { runWienerLinienImportJob } from '../../src/jobs/run-wiener-linien-import.js'
import type { MediaMirrorOptions } from '../../src/jobs/run-wiener-linien-import.js'
import {
  backfillNewsMedia,
  pruneOrphanedMedia,
} from '../../src/modules/disruptions/disruptions-repository.js'
import { validateNewsFeed } from '../../src/modules/disruptions/domain/feed-validator.js'
import { mirrorExternalImages } from '../../src/modules/disruptions/media-mirroring.js'
import { normalizeEntry } from '../../src/modules/disruptions/normalizer.js'
import { findOperatorBySlug } from '../../src/modules/operators/operators-repository.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { mapNewsFeed } from '../../src/providers/wiener-linien/mapping.js'
import { WienerLinienDisruptionProvider } from '../../src/providers/wiener-linien/wl-client.js'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch.js'
import { loadTestConfig } from './helpers/test-config.js'
import { buildNewsFeed } from './helpers/wl-feed-fixtures.js'

/**
 * Covers the news-media pipeline against a real Postgres:
 *
 *  - mirroring an allowed external image host into a locally-served
 *    /v1/media/ URL, bytes stored directly in disruption_media (migration
 *    20260917100000 — see its doc comment for why)
 *  - pruneOrphanedMedia, wired up in run-wiener-linien-import.ts
 *  - backfillNewsMedia, the one-off repair path cli/backfill-news-media.ts
 *    drives for rows that already have a broken, previously-imported
 *    description_html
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

const IMAGE_HOST = 'stwlciptstruct828prod.blob.core.windows.net'
const IMAGE_URL = `https://${IMAGE_HOST}/skizze.jpg`
const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const PNG_BYTES = Buffer.from(PNG_1X1_BASE64, 'base64')
const MEDIA_URL_PREFIX = '/v1/media/'
const NEWS_ENTRY = {
  name: 'N1',
  title: 'Bauarbeiten S-Bahn-Stammstrecke',
  description: `<p>Text</p><img src="${IMAGE_URL}" alt="Skizze">`,
}

async function truncateDynamicTables(): Promise<void> {
  await sql`TRUNCATE TABLE disruption_media, disruption_versions, disruption_impacts, external_references, disruptions, lines, import_runs, source_status RESTART IDENTITY CASCADE`.execute(
    db,
  )
}

function fetchForNewsFeed(feed: unknown, imageStatus: 'ok' | 'unreachable' = 'ok'): typeof fetch {
  return fakeFetch({
    [config.WL_NEWS_FEED_URL]: jsonResponse(feed),
    ...(imageStatus === 'ok'
      ? { [IMAGE_URL]: () => new Response(PNG_BYTES, { status: 200 }) }
      : {}),
  })
}

/** `allowedHosts: []` reproduces the historical bug state: the image host is unknown to the allowlist, so mirroring fails and the sanitizer strips `<img src>` on import. */
function runNewsImport(fetchImpl: typeof fetch, allowedHosts: string[] = [IMAGE_HOST]) {
  const media: MediaMirrorOptions = {
    config: {
      allowedHosts,
      maxBytes: config.MEDIA_MAX_BYTES,
      connectTimeoutMs: config.HTTP_CONNECT_TIMEOUT_MS,
      totalTimeoutMs: config.MEDIA_TIMEOUT_MS,
    },
    urlPrefix: MEDIA_URL_PREFIX,
    // Same fake fetch as the feed provider below — fetchForNewsFeed's dict
    // already maps the image URL too, so media mirroring routes through it
    // instead of hitting the real network.
    fetchImpl,
  }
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
    source: 'wl_news',
    providerId: 'wiener-linien',
    operatorSlug: 'wiener-linien',
    categoryScope: 'news',
    validate: validateNewsFeed,
    map: mapNewsFeed,
    importRunRetentionDays: config.IMPORT_RUN_RETENTION_DAYS,
    media,
    sanitizeMediaUrlPrefix: MEDIA_URL_PREFIX,
  })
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

describe('Wiener Linien news import — media mirroring', () => {
  it('mirrors an allowed external image, storing its bytes in disruption_media and rewriting description_html to a local /v1/media/ URL', async () => {
    const outcome = await runNewsImport(fetchForNewsFeed(buildNewsFeed([NEWS_ENTRY])))
    expect(outcome).toBe('success')

    const row = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
    expect(row.description_html).toContain(MEDIA_URL_PREFIX)
    expect(row.description_html).not.toContain(IMAGE_HOST)

    const media = await db.selectFrom('disruption_media').selectAll().execute()
    expect(media).toHaveLength(1)
    expect(media[0]?.source_url).toBe(IMAGE_URL)
    expect(media[0]?.content_type).toBe('image/png')
    expect(media[0]?.bytes?.equals(PNG_BYTES)).toBe(true)
  })

  it('reproduces the historical bug when the image host is not allowlisted: src is stripped, nothing is mirrored', async () => {
    const outcome = await runNewsImport(fetchForNewsFeed(buildNewsFeed([NEWS_ENTRY])), [])
    expect(outcome).toBe('success')

    const row = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
    expect(row.description_html).not.toContain('src=')
    expect(await db.selectFrom('disruption_media').selectAll().execute()).toEqual([])
  })
})

describe('re-importing an otherwise-unchanged entry', () => {
  it('refreshes description_html to the freshly mirrored file when only the image URL changes, even though contentHash normalizes it away as "unchanged"', async () => {
    await runNewsImport(fetchForNewsFeed(buildNewsFeed([NEWS_ENTRY])))
    const before = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
    const oldFilename = before.description_html.match(/\/v1\/media\/([^"]+)/)?.[1]
    expect(oldFilename).toBeTruthy()

    // Simulates Wiener Linien swapping the "Skizze" to a new URL while the
    // surrounding text stays byte-identical — computeContentHash's <img
    // src> normalization (content-hash.ts) makes this land in
    // upsertDisruptionContent's "unchanged" branch, which must still sync
    // description_html to the new file or the response keeps serving a
    // filename that pruneOrphanedMedia is about to delete as an orphan
    // (nothing references it), while the actually-current image never
    // becomes reachable.
    const NEW_IMAGE_URL = `https://${IMAGE_HOST}/skizze-v2.jpg`
    const replacedEntry = {
      ...NEWS_ENTRY,
      description: `<p>Text</p><img src="${NEW_IMAGE_URL}" alt="Skizze">`,
    }
    const outcome = await runNewsImport(
      fakeFetch({
        [config.WL_NEWS_FEED_URL]: jsonResponse(buildNewsFeed([replacedEntry])),
        [NEW_IMAGE_URL]: () => new Response(PNG_BYTES, { status: 200 }),
      }),
    )
    expect(outcome).toBe('success')

    const after = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
    expect(after.content_hash).toBe(before.content_hash)
    expect(after.last_changed_at.getTime()).toBe(before.last_changed_at.getTime())
    expect(after.description_html).toContain(MEDIA_URL_PREFIX)
    expect(after.description_html).not.toContain(oldFilename as string)

    const versions = await db
      .selectFrom('disruption_versions')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .executeTakeFirst()
    expect(versions?.count).toBe('1')

    // The new image survives the same import run's pruneOrphanedMedia pass
    // (run-wiener-linien-import.ts) because description_html now names it.
    const media = await db.selectFrom('disruption_media').selectAll().execute()
    expect(media).toHaveLength(1)
    expect(media[0]?.source_url).toBe(NEW_IMAGE_URL)
    expect(media[0]?.bytes?.equals(PNG_BYTES)).toBe(true)
  })

  it('backfills a media row whose bytes were lost (e.g. pre-migration NULLs) on the next unchanged re-import', async () => {
    await runNewsImport(fetchForNewsFeed(buildNewsFeed([NEWS_ENTRY])))
    // Simulates a row from before migration 20260917100000 added bytes/
    // content_type — filename/source_url already existed, the actual file
    // only ever lived on local disk and never survived a deploy.
    await db.updateTable('disruption_media').set({ bytes: null, content_type: null }).execute()

    const outcome = await runNewsImport(fetchForNewsFeed(buildNewsFeed([NEWS_ENTRY])))
    expect(outcome).toBe('success')

    // persistMedia's insert conflicts on (disruption_id, filename) — the
    // filename is derived solely from the source URL (media-store.ts's
    // urlCacheKey), so a re-import of the same image always hits this
    // exact conflict. A `doNothing()` conflict action would leave bytes
    // NULL forever; the fix updates the row instead.
    const media = await db.selectFrom('disruption_media').selectAll().execute()
    expect(media).toHaveLength(1)
    expect(media[0]?.bytes?.equals(PNG_BYTES)).toBe(true)
    expect(media[0]?.content_type).toBe('image/png')
  })
})

describe('pruneOrphanedMedia', () => {
  it('removes a disruption_media row once no longer referenced in description_html', async () => {
    await runNewsImport(fetchForNewsFeed(buildNewsFeed([NEWS_ENTRY])))

    // Simulates WL swapping the "Skizze" in a later feed update — the old
    // filename falls out of description_html but the row is untouched by
    // anything else until pruneOrphanedMedia runs.
    await db.updateTable('disruptions').set({ description_html: '<p>replaced</p>' }).execute()

    const result = await pruneOrphanedMedia(db)

    expect(result).toEqual({ dbOrphansRemoved: 1 })
    expect(await db.selectFrom('disruption_media').selectAll().execute()).toEqual([])
  })

  it('keeps a still-referenced row even once the owning disruption has ended', async () => {
    await runNewsImport(fetchForNewsFeed(buildNewsFeed([NEWS_ENTRY])))
    await db.updateTable('disruptions').set({ status: 'deleted' }).execute()

    const result = await pruneOrphanedMedia(db)

    expect(result).toEqual({ dbOrphansRemoved: 0 })
    expect(await db.selectFrom('disruption_media').selectAll().execute()).toHaveLength(1)
  })

  it('does nothing when disruption_media is empty', async () => {
    const result = await pruneOrphanedMedia(db)

    expect(result).toEqual({ dbOrphansRemoved: 0 })
  })
})

describe('backfillNewsMedia', () => {
  /** Re-runs the same mirror-then-normalize pipeline cli/backfill-news-media.ts drives, with the host now allowlisted. */
  async function buildCandidates(feed: unknown) {
    const operator = await findOperatorBySlug(db, 'wiener-linien')
    if (!operator) {
      throw new Error('operator not seeded')
    }
    const batch = mapNewsFeed(feed)
    const imageFetch = fakeFetch({ [IMAGE_URL]: () => new Response(PNG_BYTES, { status: 200 }) })
    const candidates = []
    for (const entry of batch.entries) {
      const mirrored = await mirrorExternalImages(
        entry.descriptionHtml,
        entry.externalId,
        {
          allowedHosts: [IMAGE_HOST],
          maxBytes: config.MEDIA_MAX_BYTES,
          connectTimeoutMs: config.HTTP_CONNECT_TIMEOUT_MS,
          totalTimeoutMs: config.MEDIA_TIMEOUT_MS,
        },
        MEDIA_URL_PREFIX,
        imageFetch,
      )
      const normalized = normalizeEntry(
        { ...entry, descriptionHtml: mirrored.html },
        { providerId: 'wiener-linien', operatorId: operator.id, mediaUrlPrefix: MEDIA_URL_PREFIX },
      )
      candidates.push({ externalId: entry.externalId, normalized, media: mirrored.downloaded })
    }
    return candidates
  }

  it('repairs a broken row without creating a new version or moving last_changed_at', async () => {
    // Reproduce the historical bug: imported once while the host was
    // disallowed, exactly the starting state this CLI targets.
    await runNewsImport(fetchForNewsFeed(buildNewsFeed([NEWS_ENTRY])), [])
    const before = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
    expect(before.description_html).not.toContain('src=')
    const versionsBefore = await db
      .selectFrom('disruption_versions')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .executeTakeFirst()

    const candidates = await buildCandidates(buildNewsFeed([NEWS_ENTRY]))

    const result = await db
      .transaction()
      .execute((trx) => backfillNewsMedia(trx, 'wiener-linien', candidates))

    expect(result.updated).toBe(1)
    expect(result.rows[0]?.outcome).toBe('updated')

    const after = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
    expect(after.description_html).toContain(MEDIA_URL_PREFIX)
    expect(after.content_hash).not.toBe(before.content_hash)
    expect(after.last_changed_at.getTime()).toBe(before.last_changed_at.getTime())

    const versionsAfter = await db
      .selectFrom('disruption_versions')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .executeTakeFirst()
    expect(versionsAfter?.count).toBe(versionsBefore?.count)

    const media = await db.selectFrom('disruption_media').selectAll().execute()
    expect(media).toHaveLength(1)
    expect(media[0]?.bytes?.equals(PNG_BYTES)).toBe(true)
  })

  it('skips a row where something besides description_html also changed, leaving it untouched', async () => {
    await runNewsImport(fetchForNewsFeed(buildNewsFeed([NEWS_ENTRY])), [])
    // Simulates a genuine editorial change landing between the broken
    // import and this backfill run.
    await db.updateTable('disruptions').set({ title: 'Ein ganz anderer Titel' }).execute()
    const before = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()

    const candidates = await buildCandidates(buildNewsFeed([NEWS_ENTRY]))
    const result = await db
      .transaction()
      .execute((trx) => backfillNewsMedia(trx, 'wiener-linien', candidates))

    expect(result.updated).toBe(0)
    expect(result.rows[0]?.outcome).toBe('skipped-content-mismatch')

    const after = await db.selectFrom('disruptions').selectAll().executeTakeFirstOrThrow()
    expect(after.description_html).toBe(before.description_html)
  })

  it('reports not-found for a candidate with no matching external_references row', async () => {
    const candidates = await buildCandidates(
      buildNewsFeed([{ ...NEWS_ENTRY, name: 'never-imported' }]),
    )

    const result = await db
      .transaction()
      .execute((trx) => backfillNewsMedia(trx, 'wiener-linien', candidates))

    expect(result.updated).toBe(0)
    expect(result.rows[0]?.outcome).toBe('not-found')
  })

  it('never attaches media to a retired (historical) disruption when the same external_id also has an active mapping elsewhere (ADR-0024)', async () => {
    // disruptionActive: the real, current mapping for N1 — created first,
    // so its external_references row is the physically/chronologically
    // FIRST row for external_id 'N1'. This is deliberate: a naive query
    // without the retired_at filter combined with `new Map(rows.map(...))`
    // "last write wins" semantics would, if the two rows for 'N1' happened
    // to come back in insertion order, resolve to whichever row was
    // inserted LAST — which must be the *historical* one below for this
    // test to actually exercise the missing filter, not just happen to
    // land on the right answer by insertion-order coincidence.
    await runNewsImport(fetchForNewsFeed(buildNewsFeed([NEWS_ENTRY])), [])
    const disruptionActive = await db
      .selectFrom('disruptions')
      .selectAll()
      .executeTakeFirstOrThrow()

    // disruptionHistorical: a decoy, unrelated disruption. Its N1 mapping is
    // inserted retired from the start (never itself active) and, crucially,
    // inserted AFTER disruptionActive's row above — the "last write wins"
    // failure mode this reproduces.
    const disruptionHistorical = await db
      .insertInto('disruptions')
      .values({
        public_id: 'disruption-historical',
        provider_id: disruptionActive.provider_id,
        operator_id: disruptionActive.operator_id,
        category_id: disruptionActive.category_id,
        kind: disruptionActive.kind,
        classifier_version: disruptionActive.classifier_version,
        is_news: disruptionActive.is_news,
        is_stop_change: disruptionActive.is_stop_change,
        status: 'deleted',
        title: 'Ein längst vergangenes, unabhängiges Ereignis',
        description: 'Nicht mehr relevant',
        description_html: 'Nicht mehr relevant',
        content_hash: 'disruption-historical-hash',
        grouping_key: 'disruption-historical-key',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await db
      .insertInto('external_references')
      .values({
        entity_type: 'disruption',
        entity_id: disruptionHistorical.id,
        provider_id: 'wiener-linien',
        external_id: 'N1',
        retired_at: new Date('2020-01-01T00:00:00.000Z'),
      })
      .execute()

    const candidates = await buildCandidates(buildNewsFeed([NEWS_ENTRY]))
    const result = await db
      .transaction()
      .execute((trx) => backfillNewsMedia(trx, 'wiener-linien', candidates))

    expect(result.updated).toBe(1)
    expect(result.rows[0]?.publicId).toBe(disruptionActive.public_id)

    const untouchedHistorical = await db
      .selectFrom('disruptions')
      .selectAll()
      .where('id', '=', disruptionHistorical.id)
      .executeTakeFirstOrThrow()
    expect(untouchedHistorical.description_html).toBe('Nicht mehr relevant')

    const patchedActive = await db
      .selectFrom('disruptions')
      .selectAll()
      .where('id', '=', disruptionActive.id)
      .executeTakeFirstOrThrow()
    expect(patchedActive.description_html).toContain(MEDIA_URL_PREFIX)

    const media = await db
      .selectFrom('disruption_media')
      .selectAll()
      .where('disruption_id', '=', disruptionActive.id)
      .execute()
    expect(media).toHaveLength(1)
  })
})

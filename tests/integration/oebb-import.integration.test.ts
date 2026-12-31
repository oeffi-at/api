// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { sql } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import pino from 'pino'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../../src/app/app.js'
import { validateOebbFeed } from '../../src/modules/disruptions/domain/feed-validator.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { mapOebbFeed } from '../../src/providers/oebb/mapping.js'
import { OebbDisruptionProvider } from '../../src/providers/oebb/oebb-client.js'
import { runWienerLinienImportJob } from '../../src/jobs/run-wiener-linien-import.js'
import { fakeFetch, xmlResponse } from './helpers/fake-fetch.js'
import { loadTestConfig } from './helpers/test-config.js'
import { buildEmptyOebbFeed, buildOebbFeed } from './helpers/oebb-feed-fixtures.js'
import type { Kysely } from 'kysely'

/**
 * End-to-end coverage of the ÖBB adapter's core acceptance criteria,
 * mirroring wiener-linien-import.integration.test.ts's structure (Phase 2
 * acceptance criteria carried over — the original rebuild plan's Phase 5
 * didn't define new ones, module 1 reuses the same import pipeline, see
 * docs/adr/0009-oebb-category-and-state-mapping.md).
 *
 * Runs a real import job against a real Postgres, with only the outbound
 * HTTP fetch faked — everything from feed validation through persistence
 * to the HTTP API is the genuine code path.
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
  await sql`TRUNCATE TABLE disruption_media, disruption_versions, disruption_impacts, external_references, disruptions, lines, import_runs, source_status RESTART IDENTITY CASCADE`.execute(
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
    provider: new OebbDisruptionProvider(
      {
        feedUrl: config.OEBB_FEED_URL,
        connectTimeoutMs: config.HTTP_CONNECT_TIMEOUT_MS,
        totalTimeoutMs: config.HTTP_TOTAL_TIMEOUT_MS,
        maxBytes: config.HTTP_MAX_RESPONSE_BYTES,
      },
      fetchImpl,
    ),
    source: 'oebb',
    providerId: 'oebb',
    operatorSlug: 'oebb',
    categoryScope: 'traffic',
    validate: validateOebbFeed,
    map: mapOebbFeed,
    importRunRetentionDays: config.IMPORT_RUN_RETENTION_DAYS,
    sanitizeMediaUrlPrefix: config.MEDIA_URL_PREFIX,
  })
}

function fetchForFeed(feedXml: string): typeof fetch {
  return fakeFetch({ [config.OEBB_FEED_URL]: xmlResponse(feedXml) })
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

describe('ÖBB disruptions import — idempotency and versioning', () => {
  it('creates one disruption on first import', async () => {
    const outcome = await runImport(
      fetchForFeed(buildOebbFeed([{ guidSlug: 'baustelle_a1', title: 'A1 Westbahn' }])),
    )

    expect(outcome).toBe('success')
    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('disruption_versions')).toBe(1)
    expect(await countRows('external_references')).toBe(1)
  })

  it('is idempotent: re-importing the identical feed creates no new rows', async () => {
    const feed = buildOebbFeed([{ guidSlug: 'baustelle_a1', title: 'A1 Westbahn' }])

    await runImport(fetchForFeed(feed))
    const outcome = await runImport(fetchForFeed(feed))

    expect(outcome).toBe('success')
    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('disruption_versions')).toBe(1)
    expect(await countRows('external_references')).toBe(1)
  })

  it('does not create a new version when content is unchanged', async () => {
    const feed = buildOebbFeed([
      { guidSlug: 'baustelle_a1', title: 'A1 Westbahn', description: 'Erste Beschreibung' },
    ])

    await runImport(fetchForFeed(feed))
    await runImport(fetchForFeed(feed))
    await runImport(fetchForFeed(feed))

    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('disruption_versions')).toBe(1)
  })

  it('creates a new version when the description genuinely changes', async () => {
    const v1 = buildOebbFeed([
      { guidSlug: 'baustelle_a1', title: 'A1 Westbahn', description: 'Erste Beschreibung' },
    ])
    const v2 = buildOebbFeed([
      { guidSlug: 'baustelle_a1', title: 'A1 Westbahn', description: 'Zweite Beschreibung' },
    ])

    await runImport(fetchForFeed(v1))
    await runImport(fetchForFeed(v2))

    expect(await countRows('disruptions')).toBe(1)
    expect(await countRows('disruption_versions')).toBe(2)
  })

  it('marks a disruption deleted once it is missing from two consecutive accepted feeds', async () => {
    await runImport(
      fetchForFeed(buildOebbFeed([{ guidSlug: 'baustelle_a1', title: 'A1 Westbahn' }])),
    )
    // ADR-0035: the first accepted miss only marks the member pending.
    await runImport(fetchForFeed(buildEmptyOebbFeed()))
    const pending = await db.selectFrom('disruptions').select(['status']).executeTakeFirstOrThrow()
    expect(pending.status).toBe('active')
    await runImport(fetchForFeed(buildEmptyOebbFeed()))

    const row = await db.selectFrom('disruptions').select(['status']).executeTakeFirstOrThrow()
    expect(row.status).toBe('deleted')
  })
})

describe('ÖBB disruptions import — deletion guard', () => {
  it('blocks mass-termination when a feed drops far more than the active baseline (broken/incomplete feed)', async () => {
    const entries = Array.from({ length: 6 }, (_, i) => ({
      guidSlug: `baustelle_${i}`,
      title: `Baustelle ${i}`,
    }))
    await runImport(fetchForFeed(buildOebbFeed(entries)))
    expect(await countRows('disruptions')).toBe(6)

    const outcome = await runImport(fetchForFeed(buildEmptyOebbFeed()))

    expect(outcome).toBe('stale')
    const activeCount = await db
      .selectFrom('disruptions')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .where('status', '=', 'active')
      .executeTakeFirst()
    expect(Number(activeCount?.count ?? 0)).toBe(6)
  })
})

describe('ÖBB disruptions import — feed failure handling', () => {
  it('marks the source stale (not error) when the feed fails to fetch, leaving existing data untouched', async () => {
    await runImport(
      fetchForFeed(buildOebbFeed([{ guidSlug: 'baustelle_a1', title: 'A1 Westbahn' }])),
    )

    const failingFetch = fakeFetch({
      [config.OEBB_FEED_URL]: () => {
        throw new Error('ECONNRESET')
      },
    })
    const outcome = await runImport(failingFetch)

    expect(outcome).toBe('stale')
    expect(await countRows('disruptions')).toBe(1)

    const status = await db
      .selectFrom('source_status')
      .selectAll()
      .where('source', '=', 'oebb')
      .executeTakeFirstOrThrow()
    expect(status.status).toBe('stale')
  })

  it('marks the source stale when the feed fails structural validation (empty channel)', async () => {
    const outcome = await runImport(fetchForFeed('<rss><channel></channel></rss>'))

    expect(outcome).toBe('stale')
    expect(await countRows('disruptions')).toBe(0)
  })
})

describe('ÖBB disruptions import — category mapping and canonical model fit', () => {
  it('classifies baustelle as construction and streckeninfo as disruption, with Bundesland states in provider_meta', async () => {
    await runImport(
      fetchForFeed(
        buildOebbFeed([
          {
            guidSlug: 'baustelle_a1',
            title: 'A1 Westbahn',
            categoryType: 'baustelle',
            states: ['Wien', 'Niederösterreich'],
          },
          {
            guidSlug: 'streckeninfo_suedbahn',
            title: 'Südbahn Verspätungen',
            categoryType: 'streckeninfo',
            states: ['Steiermark'],
          },
        ]),
      ),
    )

    const rows = await db
      .selectFrom('disruptions')
      .select(['kind', 'category_id', 'provider_meta', 'operator_id'])
      .orderBy('category_id')
      .execute()

    expect(rows).toHaveLength(2)
    const baustelle = rows.find((row) => row.category_id === -2)
    const streckeninfo = rows.find((row) => row.category_id === -3)

    expect(baustelle?.category_id).toBe(-2)
    expect(baustelle?.kind).toBe('construction')
    expect((baustelle?.provider_meta as unknown as { states: string[] }).states).toEqual([
      'Wien',
      'Niederösterreich',
    ])

    expect(streckeninfo?.category_id).toBe(-3)
    expect(streckeninfo?.kind).toBe('disruption')

    // No lines/stops for ÖBB — zero disruption_impacts rows is the
    // correct, expected state (see ADR-0009), not a bug.
    expect(await countRows('disruption_versions')).toBe(2)
  })

  it('exposes ÖBB disruptions via the unified GET /v1/disruptions endpoint with empty impacts, when OEBB_ENABLED is on', async () => {
    await runImport(
      fetchForFeed(buildOebbFeed([{ guidSlug: 'baustelle_a1', title: 'A1 Westbahn' }])),
    )

    // oebbEnabled: true — explicit, so this keeps testing the pipeline even
    // if the default ever changes again (ADR-0042 made it the default).
    const app = createApp({
      db,
      logger,
      oebbEnabled: true,
    })
    const res = await app.request('/v1/disruptions?provider=oebb')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      data: Array<{ id: string; provider: string; operator: { slug: string }; impacts: unknown[] }>
    }

    expect(body.data).toHaveLength(1)
    expect(body.data[0]).toMatchObject({
      provider: 'oebb',
      operator: { slug: 'oebb' },
      impacts: [],
    })
  })

  it('shows ÖBB disruptions by default with a source_url to the original message (ADR-0042)', async () => {
    await runImport(
      fetchForFeed(buildOebbFeed([{ guidSlug: 'baustelle_a1', title: 'A1 Westbahn' }])),
    )

    // oebbEnabled omitted — must default to true, same as createApp() in
    // production without OEBB_ENABLED set.
    const app = createApp({ db, logger })
    const res = await app.request('/v1/disruptions?provider=oebb')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: Array<{ id: string; source_url: string | null }> }
    expect(body.data).toHaveLength(1)
    expect(body.data[0]?.source_url).toBe(
      'https://www.unsereoebb.at/verkehrsmeldungen/baustelle_a1',
    )

    const detail = (await (await app.request(`/v1/disruptions/${body.data[0]?.id}`)).json()) as {
      data: { source_url: string | null }
    }
    expect(detail.data.source_url).toBe('https://www.unsereoebb.at/verkehrsmeldungen/baustelle_a1')
  })

  it('does not classify an ÖBB item as line-wide location_scope', async () => {
    // mapOebbFeed never populates provider_meta.relatedStops — ÖBB has no
    // Wiener-Linien RBL concept at all. classifyLocationScope's own
    // relatedStopRbls.length===0 branch answers "line" for a genuinely
    // line-wide WL message; applied unconditionally it would ALSO label
    // every regional ÖBB notice "line" (asserting a WL-specific meaning
    // that plainly doesn't apply). Must be "unresolved" instead: no
    // location was resolved, without any false claim about why.
    await runImport(
      fetchForFeed(buildOebbFeed([{ guidSlug: 'baustelle_a1', title: 'A1 Westbahn' }])),
    )

    const app = createApp({ db, logger, oebbEnabled: true })
    const res = await app.request('/v1/disruptions?provider=oebb')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      data: Array<{ location_scope: string; affected_stations: unknown[] }>
    }

    expect(body.data).toHaveLength(1)
    expect(body.data[0]).toMatchObject({ location_scope: 'unresolved', affected_stations: [] })
  })
})

describe('ÖBB disruptions — hidden while OEBB_ENABLED is explicitly off (opt-out, ADR-0026)', () => {
  it('omits ÖBB disruptions from GET /v1/disruptions, even when explicitly filtered by provider=oebb', async () => {
    await runImport(
      fetchForFeed(buildOebbFeed([{ guidSlug: 'baustelle_a1', title: 'A1 Westbahn' }])),
    )

    // Explicit opt-out — since ADR-0042 the default is on.
    const app = createApp({ db, logger, oebbEnabled: false })
    const res = await app.request('/v1/disruptions?provider=oebb')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: unknown[] }
    expect(body.data).toHaveLength(0)
  })

  it('404s GET /v1/disruptions/{id} for an ÖBB disruption', async () => {
    await runImport(
      fetchForFeed(buildOebbFeed([{ guidSlug: 'baustelle_a1', title: 'A1 Westbahn' }])),
    )

    const enabledApp = createApp({
      db,
      logger,
      oebbEnabled: true,
    })
    const listRes = await enabledApp.request('/v1/disruptions?provider=oebb')
    const listBody = (await listRes.json()) as { data: Array<{ id: string }> }
    const id = listBody.data[0]?.id
    expect(id).toBeTruthy()

    const disabledApp = createApp({ db, logger, oebbEnabled: false })
    const detailRes = await disabledApp.request(`/v1/disruptions/${id}`)
    expect(detailRes.status).toBe(404)
  })

  it('404s POST /v1/disruptions/{id}/confirmations for an ÖBB disruption (write-path gap, PR5.1)', async () => {
    await runImport(
      fetchForFeed(buildOebbFeed([{ guidSlug: 'baustelle_a1', title: 'A1 Westbahn' }])),
    )

    const enabledApp = createApp({
      db,
      logger,
      oebbEnabled: true,
    })
    const listRes = await enabledApp.request('/v1/disruptions?provider=oebb')
    const listBody = (await listRes.json()) as { data: Array<{ id: string }> }
    const id = listBody.data[0]?.id
    expect(id).toBeTruthy()

    // A disabled provider's public_id is still guessable — confirming it
    // must 404 the same way GET /v1/disruptions/{id} already does, not
    // silently succeed against the still-present DB row.
    const disabledApp = createApp({ db, logger, oebbEnabled: false })
    const confirmRes = await disabledApp.request(`/v1/disruptions/${id}/confirmations`, {
      method: 'POST',
    })
    expect(confirmRes.status).toBe(404)
  })

  it('reports oebb as status "disabled" (not stale/error) via GET /v1/context, and excludes it from the revision hash', async () => {
    const enabledApp = createApp({
      db,
      logger,
      oebbEnabled: true,
    })
    const beforeRevision = (
      (await (await enabledApp.request('/v1/context')).json()) as {
        data: { revision: string }
      }
    ).data.revision

    await runImport(
      fetchForFeed(buildOebbFeed([{ guidSlug: 'baustelle_a1', title: 'A1 Westbahn' }])),
    )

    // The import changed an active ÖBB row's last_changed_at — with the
    // provider disabled, the public revision must not move because of it.
    const disabledApp = createApp({ db, logger, oebbEnabled: false })
    const contextBody = (await (await disabledApp.request('/v1/context')).json()) as {
      data: { revision: string; sources: Array<{ source: string; status: string }> }
    }
    const oebbSource = contextBody.data.sources.find((s) => s.source === 'oebb')
    expect(oebbSource).toMatchObject({
      status: 'disabled',
      last_success_at: null,
      last_attempt_at: null,
      message: null,
    })
    expect(contextBody.data.revision).toBe(beforeRevision)
  })
})

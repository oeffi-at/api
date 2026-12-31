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
  UnknownRow,
} from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import pino from 'pino'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../../src/app/app.js'
import { runWienerLinienImportJob } from '../../src/jobs/run-wiener-linien-import.js'
import { listDisruptions } from '../../src/modules/disruptions/disruptions-read-repository.js'
import { validateDisruptionsFeed } from '../../src/modules/disruptions/domain/feed-validator.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { mapDisruptionsFeed } from '../../src/providers/wiener-linien/mapping.js'
import { WienerLinienDisruptionProvider } from '../../src/providers/wiener-linien/wl-client.js'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch.js'
import { loadTestConfig } from './helpers/test-config.js'
import { buildDisruptionsFeed } from './helpers/wl-feed-fixtures.js'
import type { DisruptionEntrySpec } from './helpers/wl-feed-fixtures.js'

/**
 * ADR-0040 related disruptions (read-side link, never a merge) and
 * ADR-0041 slug v2 for newly created disruptions.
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

function runImport(entries: DisruptionEntrySpec[]) {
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
      fakeFetch({
        [config.WL_DISRUPTIONS_FEED_URL]: jsonResponse(buildDisruptionsFeed(entries)),
      }),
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

// Titles as imported on 2026-09-27 (line 18, one real event), plus a
// neighbour on 11A and an unrelated rescue operation on 18.
const SLOTS = 'Veranstaltung\nBetrieb ab Schlachthausgasse >'
const WORDING = 'Fahrtbehinderung\nVeranstaltung'
const LINE_WIDE = '18: Veranstaltung'
const ELEVEN_A = 'Veranstaltung\nBetrieb ab Sturgasse'
const RESCUE = 'Fahrtbehinderung\nwegen Rettungseinsatz'

const LINE_18_EVENT: DisruptionEntrySpec[] = [
  { name: 'R3605-118', title: SLOTS, description: SLOTS, relatedLines: ['18'] },
  {
    name: 'R2420-118',
    title: WORDING,
    description: WORDING,
    relatedLines: ['18', '11A'],
    startOffsetSeconds: 10_000,
  },
  {
    name: 'R3700-118',
    title: LINE_WIDE,
    description: 'Linie 18: Nach einer Fahrtbehinderung kommt es zu unterschiedlichen Intervallen.',
    relatedLines: ['18'],
    startOffsetSeconds: 20_000,
  },
  {
    name: 'R4000-411',
    title: ELEVEN_A,
    description: ELEVEN_A,
    relatedLines: ['11A'],
    startOffsetSeconds: 30_000,
  },
  {
    name: 'R3800-118',
    title: RESCUE,
    description: RESCUE,
    relatedLines: ['18'],
    startOffsetSeconds: 40_000,
  },
]

interface PublicItem {
  id: string
  title: string
  related: Array<{ id: string; shared_lines: string[]; shared_causes: string[] }>
}

async function listByTitle(): Promise<Map<string, PublicItem>> {
  const res = await createApp({ db, logger }).request('/v1/disruptions?per_page=50')
  expect(res.status).toBe(200)
  const body = (await res.json()) as { data: PublicItem[] }
  return new Map(body.data.map((item) => [item.title, item]))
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
  await sql`TRUNCATE TABLE disruption_media, disruption_versions, disruption_impacts, external_references, disruptions, lines, import_runs, source_status RESTART IDENTITY CASCADE`.execute(
    db,
  )
})

describe('related disruptions (ADR-0040)', () => {
  it('links the line-18 event messages to each other in the list, and not the rescue operation', async () => {
    await runImport(LINE_18_EVENT)
    const byTitle = await listByTitle()
    const idOf = (title: string) => byTitle.get(title)!.id
    const relatedOf = (title: string) => byTitle.get(title)!.related.map((r) => r.id)

    // Newest start first (Nachtrag 2026-11 zu ADR-0040).
    expect(relatedOf(SLOTS)).toEqual([idOf(LINE_WIDE), idOf(WORDING)])
    expect(relatedOf(LINE_WIDE)).toEqual([idOf(WORDING), idOf(SLOTS)])
    expect(relatedOf(RESCUE)).toEqual([])
    expect(byTitle.get(SLOTS)!.related[0]).toMatchObject({
      shared_lines: ['18'],
      shared_causes: ['event'],
      relation: 'shared_cause',
      // WL category 3 is the stop-display category (ADR-0044).
      is_stop_notice: true,
      repeat_count: 1,
    })
  })

  it('links only direct neighbours — 11A reaches the mixed 18/11A message, not the rest', async () => {
    await runImport(LINE_18_EVENT)
    const byTitle = await listByTitle()
    expect(byTitle.get(ELEVEN_A)!.related.map((r) => r.id)).toEqual([byTitle.get(WORDING)!.id])
    expect(byTitle.get(WORDING)!.related.map((r) => r.id)).toEqual([
      byTitle.get(ELEVEN_A)!.id,
      byTitle.get(LINE_WIDE)!.id,
      byTitle.get(SLOTS)!.id,
    ])
  })

  it('serves the same links on the detail, independent of list pagination', async () => {
    await runImport(LINE_18_EVENT)
    const byTitle = await listByTitle()
    const res = await createApp({ db, logger }).request(
      `/v1/disruptions/${byTitle.get(LINE_WIDE)!.id}`,
    )
    const detail = ((await res.json()) as { data: PublicItem }).data
    expect(detail.related.map((r) => r.id)).toEqual(
      byTitle.get(LINE_WIDE)!.related.map((r) => r.id),
    )

    // Page size 1: the related disruptions lie on other pages and are still listed.
    const page = await createApp({ db, logger }).request('/v1/disruptions?per_page=1')
    const [first] = ((await page.json()) as { data: PublicItem[] }).data
    expect(first!.related).toEqual(byTitle.get(first!.title)!.related)
  })

  it('keeps a constant number of bind parameters for the related lookup (issue #27)', async () => {
    async function relatedQueryParameters(count: number): Promise<number> {
      await sql`TRUNCATE TABLE disruption_versions, disruption_impacts, external_references, disruptions, lines, import_runs, source_status RESTART IDENTITY CASCADE`.execute(
        db,
      )
      await runImport(
        Array.from({ length: count }, (_, i) => ({
          name: `R${5000 + i}-118`,
          title: `Veranstaltung\nBetrieb ab Haltestelle ${i}`,
          relatedLines: ['18'],
          startOffsetSeconds: i * 10_000,
        })),
      )
      const plugin = new RelatedQueryPlugin()
      const { items } = await listDisruptions(db.withPlugin(plugin), { page: 1, perPage: 50 })
      expect(items.every((item) => (item.related ?? []).length === Math.min(count - 1, 10))).toBe(
        true,
      )
      expect(plugin.counts).toHaveLength(1)
      return plugin.counts[0]!
    }
    expect(await relatedQueryParameters(30)).toBe(await relatedQueryParameters(3))
  })
})

/** Bind-parameter count of the related-disruptions query (the one using unnest). */
class RelatedQueryPlugin implements KyselyPlugin {
  readonly counts: number[] = []
  readonly #compiler = new PostgresQueryCompiler()

  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    const compiled = this.#compiler.compileQuery(args.node, args.queryId)
    if (compiled.sql.includes('unnest(')) this.counts.push(compiled.parameters.length)
    return args.node
  }

  transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return Promise.resolve(args.result)
  }
}

describe('slug v3 for new disruptions (ADR-0051)', () => {
  it('creates new disruptions with a v3 slug: line, day of first sighting, code', async () => {
    await runImport(LINE_18_EVENT)
    const byTitle = await listByTitle()
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Vienna' }).format(new Date())
    const v3 = new RegExp(`^18-${today}-[23456789bcdfghjkmnpqrstvwxz]{5}$`)
    // Same line, same day: the code tells them apart, no -2 suffix.
    expect(byTitle.get(SLOTS)!.id).toMatch(v3)
    expect(byTitle.get(LINE_WIDE)!.id).toMatch(v3)
    expect(byTitle.get(SLOTS)!.id).not.toBe(byTitle.get(LINE_WIDE)!.id)
  })

  it('keeps the code unique across v3 slugs (partial unique index), but ignores older ids', async () => {
    await runImport(LINE_18_EVENT)
    const [first, second] = await db
      .selectFrom('disruptions')
      .select(['id', 'public_id'])
      .orderBy('id')
      .execute()
    const code = first!.public_id.slice(-5)
    // Same code under another line and day collides …
    await expect(
      db
        .updateTable('disruptions')
        .set({ public_id: `u6-2026-11-30-${code}` })
        .where('id', '=', second!.id)
        .execute(),
    ).rejects.toThrow(/disruptions_slug_v3_code_idx/)
    // … a v2 id with the same ending does not take part.
    await db
      .updateTable('disruptions')
      .set({ public_id: `18-veranstaltung-${code}` })
      .where('id', '=', second!.id)
      .execute()
  })

  it('never rewrites an existing public id, even when the title changes', async () => {
    const entry = LINE_18_EVENT[0]!
    await runImport([entry])
    await db
      .updateTable('disruptions')
      .set({ public_id: '18-veranstaltung-betrieb-ab-2026-01' })
      .execute()

    await runImport([{ ...entry, title: 'Veranstaltung\nBetrieb ab Zentralfriedhof' }])

    const rows = await db.selectFrom('disruptions').select(['public_id', 'title']).execute()
    expect(rows).toEqual([
      {
        public_id: '18-veranstaltung-betrieb-ab-2026-01',
        title: 'Veranstaltung\nBetrieb ab Zentralfriedhof',
      },
    ])
  })
})

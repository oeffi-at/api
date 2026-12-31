// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'

import { sql } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import pino from 'pino'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Kysely } from 'kysely'
import type { Logger } from 'pino'

import { createApp } from '../../src/app/app.js'
import { runWienerLinienImportJob } from '../../src/jobs/run-wiener-linien-import.js'
import { validateDisruptionsFeed } from '../../src/modules/disruptions/domain/feed-validator.js'
import { listDisruptions } from '../../src/modules/disruptions/disruptions-read-repository.js'
import {
  runDisruptionTranslationPass,
  translateSingleSource,
} from '../../src/modules/disruptions/translation/translate-disruptions.js'
import type { TranslationPassSettings } from '../../src/modules/disruptions/translation/translate-disruptions.js'
import type {
  TranslationFailure,
  TranslationProvider,
  TranslationRequest,
  TranslationResult,
} from '../../src/modules/translations/provider.js'
import {
  applyCacheRowChange,
  findCacheRowById,
  findConflictingCacheRow,
  replaceMachineTranslation,
} from '../../src/modules/translations/translation-cache-repository.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { AzureTranslatorClient } from '../../src/providers/azure-translator/azure-translator-client.js'
import { mapDisruptionsFeed } from '../../src/providers/wiener-linien/mapping.js'
import { WienerLinienDisruptionProvider } from '../../src/providers/wiener-linien/wl-client.js'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch.js'
import { loadTestConfig } from './helpers/test-config.js'
import { buildDisruptionsFeed } from './helpers/wl-feed-fixtures.js'
import type { DisruptionEntrySpec } from './helpers/wl-feed-fixtures.js'
import { assignStationsToWien } from './helpers/station-regions.js'

/**
 * Machine translation (ADR-0034) end to end against a real Postgres: real
 * Wiener Linien imports (outbound fetch faked), the real translation pass
 * with a fake TranslationProvider (no Azure call anywhere), and the real
 * HTTP API. Focus: "only new data", stale protection, atomic current
 * translation, review/quality handling, and that nothing about the
 * canonical German data changes.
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
const silent = pino({ level: 'silent' })
const config = loadTestConfig()
let db: Kysely<DB>

const SETTINGS: TranslationPassSettings = {
  sourceLanguage: 'de',
  targetLanguage: 'en',
  policyVersion: 1,
  maxCharsPerRun: 20_000,
  maxCharsPerDay: 200_000,
  historyLookbackDays: 30,
}

/** Translates text nodes only (like Azure's HTML mode) by wrapping them in EN(…). */
function fakeTranslate(input: string, format: 'text' | 'html'): string {
  if (format === 'text') {
    return `EN(${input})`
  }
  // Like Azure's HTML mode: text inside class="notranslate" stays verbatim.
  return input.replace(/(^|>)([^<]+)(?=<|$)/g, (m, prefix: string, text: string, offset: number) =>
    text.trim() === '' || input.slice(0, offset + m.length - text.length).endsWith(NOTRANSLATE_OPEN)
      ? `${prefix}${text}`
      : `${prefix}EN(${text})`,
  )
}

const NOTRANSLATE_OPEN = '<span class="notranslate">'

class FakeProvider implements TranslationProvider {
  readonly providerId = 'azure-ai-translator'
  readonly limits = { maxInputsPerRequest: 25, maxCharsPerRequest: 10_000 }
  readonly requests: TranslationRequest[] = []
  failWith: TranslationFailure | null = null
  /** Inputs containing this marker make the whole batch fail with bad_request. */
  poisonMarker: string | null = null
  /** Post-process the output (e.g. to simulate a broken HTML result). */
  mangle: ((output: string, format: 'text' | 'html') => string) | null = null

  get inputs(): string[] {
    return this.requests.flatMap((r) => r.inputs)
  }

  async translate(request: TranslationRequest): Promise<TranslationResult> {
    this.requests.push(request)
    if (this.failWith) {
      return { ok: false, failure: this.failWith }
    }
    if (this.poisonMarker && request.inputs.some((i) => i.includes(this.poisonMarker!))) {
      return { ok: false, failure: 'bad_request', status: 400 }
    }
    return {
      ok: true,
      outputs: request.inputs.map((input) => {
        const out = fakeTranslate(input, request.format)
        return this.mangle ? this.mangle(out, request.format) : out
      }),
    }
  }
}

function runImport(entries: DisruptionEntrySpec[]) {
  return runWienerLinienImportJob({
    db,
    logger: silent,
    provider: new WienerLinienDisruptionProvider(
      {
        disruptionsFeedUrl: config.WL_DISRUPTIONS_FEED_URL,
        newsFeedUrl: config.WL_NEWS_FEED_URL,
        connectTimeoutMs: config.HTTP_CONNECT_TIMEOUT_MS,
        totalTimeoutMs: config.HTTP_TOTAL_TIMEOUT_MS,
        maxBytes: config.HTTP_MAX_RESPONSE_BYTES,
      },
      fakeFetch({ [config.WL_DISRUPTIONS_FEED_URL]: jsonResponse(buildDisruptionsFeed(entries)) }),
    ),
    source: 'wl_traffic',
    providerId: 'wiener-linien',
    operatorSlug: 'wiener-linien',
    categoryScope: 'traffic',
    validate: validateDisruptionsFeed,
    map: mapDisruptionsFeed,
    importRunRetentionDays: config.IMPORT_RUN_RETENTION_DAYS,
    sanitizeMediaUrlPrefix: config.MEDIA_URL_PREFIX,
    // Tests drop entries on purpose; the guard is covered elsewhere.
    deletionGuardMaxRatio: 1,
  })
}

function runPass(
  provider: TranslationProvider,
  settings: Partial<TranslationPassSettings> = {},
  logger: Logger = silent,
) {
  return runDisruptionTranslationPass({
    db,
    provider,
    logger,
    settings: { ...SETTINGS, ...settings },
    mediaUrlPrefix: config.MEDIA_URL_PREFIX,
    excludedProviders: [],
  })
}

interface PublicDisruption {
  id: string
  title: string
  description: string
  description_html: string
  translations: {
    en?: {
      title: string
      description: string
      description_html: string
      provenance: Record<string, string>
    }
  }
  translation_availability: { en: string }
  updates?: Array<{
    description: string
    translations: { en?: { description: string; provenance: Record<string, string> } }
  }>
}

const app = () => createApp({ db, logger: silent })

async function list(): Promise<PublicDisruption[]> {
  const res = await app().request('/v1/disruptions?per_page=100')
  expect(res.status).toBe(200)
  return ((await res.json()) as { data: PublicDisruption[] }).data
}

async function byTitle(title: string): Promise<PublicDisruption> {
  const found = (await list()).find((d) => d.title === title)
  if (!found) throw new Error(`no disruption titled ${title}`)
  const res = await app().request(`/v1/disruptions/${found.id}`)
  expect(res.status).toBe(200)
  return ((await res.json()) as { data: PublicDisruption }).data
}

async function countRows(table: 'translation_cache' | 'translation_failures'): Promise<number> {
  const row = await db
    .selectFrom(table)
    .select(({ fn }) => fn.countAll<string>().as('count'))
    .executeTakeFirst()
  return Number(row?.count ?? 0)
}

/** Everything the canonical import owns — must be byte-identical before/after any translation run. */
async function canonicalSnapshot(): Promise<unknown> {
  return {
    disruptions: await db.selectFrom('disruptions').selectAll().orderBy('id').execute(),
    versions: await db.selectFrom('disruption_versions').selectAll().orderBy('id').execute(),
    references: await db.selectFrom('external_references').selectAll().orderBy('id').execute(),
    impacts: await db.selectFrom('disruption_impacts').selectAll().orderBy('id').execute(),
    importRuns: await db.selectFrom('import_runs').selectAll().orderBy('id').execute(),
    sourceStatus: await db.selectFrom('source_status').selectAll().orderBy('source').execute(),
  }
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
  await sql`TRUNCATE TABLE translation_cache, translation_watermarks, translation_failures, translation_usage, disruption_media, disruption_versions, disruption_impacts, external_references, disruptions, lines, import_runs, source_status, monitor_platforms, monitor_station_legacy_ids, monitor_stations RESTART IDENTITY CASCADE`.execute(
    db,
  )
})

const OLD = {
  name: 'old-1',
  title: 'U1: Verspätungen',
  description: 'Wegen eines Polizeieinsatzes.',
}
const NEW = { name: 'new-1', title: 'U2: Umleitung', description: 'Wegen Bauarbeiten.' }

describe('only new data is ever translated', () => {
  it('never translates a disruption that existed before activation, but does translate a new one', async () => {
    await runImport([OLD])
    const provider = new FakeProvider()

    const first = await runPass(provider)
    expect(first.watermarkCreated).toBe(true)
    expect(provider.requests).toHaveLength(0)

    await runImport([OLD, NEW])
    await runPass(provider)

    expect(provider.inputs.join('|')).not.toContain('Polizeieinsatz')
    expect(provider.inputs.join('|')).not.toContain('U1: Verspätungen')
    expect(provider.inputs).toContain('U2: Umleitung')

    const old = await byTitle('U1: Verspätungen')
    expect(old.translations).toEqual({})
    expect(old.translation_availability).toEqual({ en: 'unavailable' })

    const fresh = await byTitle('U2: Umleitung')
    expect(fresh.translation_availability).toEqual({ en: 'available' })
    expect(fresh.translations.en).toMatchObject({
      title: 'EN(U2: Umleitung)',
      description: 'EN(Wegen Bauarbeiten.)',
      provenance: {
        method: 'machine_translation',
        provider: 'azure-ai-translator',
        source_language: 'de',
        review_status: 'machine',
        quality_status: 'active',
      },
    })
    // The German original is unchanged.
    expect(fresh.description).toBe('Wegen Bauarbeiten.')
  })

  it('translates a genuinely new text version of an old disruption, but not its old versions', async () => {
    await runImport([{ ...OLD, description: 'Erste Fassung.' }])
    await runImport([{ ...OLD, description: 'Zweite Fassung.' }])
    const provider = new FakeProvider()
    await runPass(provider) // activation

    await runImport([{ ...OLD, description: 'Dritte Fassung.' }])
    await runPass(provider)

    expect(provider.inputs.some((i) => i.includes('Dritte Fassung.'))).toBe(true)
    expect(provider.inputs.some((i) => i.includes('Erste') || i.includes('Zweite'))).toBe(false)

    const detail = await byTitle('U1: Verspätungen')
    expect(detail.translation_availability.en).toBe('available')
    expect(detail.translations.en?.description).toBe('EN(Dritte Fassung.)')
    const updates = detail.updates!
    expect(updates.map((u) => u.description)).toEqual(['Zweite Fassung.', 'Dritte Fassung.'])
    expect(updates[0]!.translations).toEqual({})
    expect(updates[1]!.translations.en?.description).toBe('EN(Dritte Fassung.)')
  })

  it('does not translate on a pure time change or a pure status change', async () => {
    await runImport([OLD, { name: 'other', title: 'U4: Störung' }])
    const provider = new FakeProvider()
    await runPass(provider)

    // Time change of a pre-feature disruption: new version, same text.
    await runImport([
      { ...OLD, startOffsetSeconds: 999 },
      { name: 'other', title: 'U4: Störung' },
    ])
    // Status change: the disruption leaves the feed.
    await runImport([{ ...OLD, startOffsetSeconds: 999 }])
    await runPass(provider)

    expect(provider.requests).toHaveLength(0)
    expect(await countRows('translation_cache')).toBe(0)
  })

  it('does not re-translate a new disruption on a later time-only refresh', async () => {
    const provider = new FakeProvider()
    await runPass(provider)
    await runImport([NEW])
    await runPass(provider)
    const sent = provider.inputs.length

    await runImport([{ ...NEW, startOffsetSeconds: 12_345 }])
    const stats = await runPass(provider)

    expect(provider.inputs.length).toBe(sent)
    expect(stats.requests).toBe(0)
    const detail = await byTitle('U2: Umleitung')
    expect(detail.translation_availability.en).toBe('available')
    // The refresh shows up as an update entry with the unchanged text — it
    // shares the current translation instead of needing one of its own.
    expect(detail.updates!.map((u) => u.translations.en?.description)).toEqual([
      'EN(Wegen Bauarbeiten.)',
    ])
  })

  it('keeps old rows ineligible across a restart (a fresh run with a new provider instance)', async () => {
    await runImport([OLD])
    await runPass(new FakeProvider())
    const before = await db.selectFrom('translation_watermarks').selectAll().execute()

    const restarted = new FakeProvider()
    const stats = await runPass(restarted)

    expect(stats.watermarkCreated).toBe(false)
    expect(await db.selectFrom('translation_watermarks').selectAll().execute()).toEqual(before)
    expect(restarted.requests).toHaveLength(0)
  })

  it('does not backfill anything on a policy version bump', async () => {
    await runPass(new FakeProvider())
    await runImport([NEW])
    await runPass(new FakeProvider())
    const cached = await countRows('translation_cache')

    const bumped = new FakeProvider()
    await runPass(bumped, { policyVersion: 2 })

    expect(bumped.requests).toHaveLength(0)
    expect(await countRows('translation_cache')).toBe(cached)
  })

  it('never serves a cached translation to a pre-feature disruption with the same text', async () => {
    await runImport([OLD])
    const provider = new FakeProvider()
    await runPass(provider)
    // A new disruption with exactly the same title and text as the old one.
    await runImport([OLD, { ...OLD, name: 'twin', startOffsetSeconds: 50_000 }])
    await runPass(provider)

    const all = (await list()).filter((d) => d.title === OLD.title)
    expect(all).toHaveLength(2)
    expect(all.map((d) => d.translation_availability.en).sort()).toEqual([
      'available',
      'unavailable',
    ])
  })
})

describe('cache', () => {
  it('translates identical texts only once, and a cache hit sends nothing', async () => {
    const provider = new FakeProvider()
    await runPass(provider)
    await runImport([
      { name: 'a', title: 'Verspätungen', description: 'Wegen Schneefall.' },
      { name: 'b', title: 'Verspätungen', description: 'Wegen Schneefall.', relatedLines: ['U2'] },
    ])
    await runPass(provider)
    expect(provider.inputs.filter((i) => i === 'Verspätungen')).toHaveLength(1)

    const again = await runPass(provider)
    expect(again.requests).toBe(0)
    expect(again.unitsComplete).toBeGreaterThan(0)
  })

  it('keeps target language, format and policy version apart', async () => {
    const provider = new FakeProvider()
    await runPass(provider)
    await runImport([{ name: 'x', title: 'Züge halten', description: 'Züge halten' }])
    await runPass(provider)
    // The same German text is stored once as `text` (title) and once as `html` (body).
    const rows = await db
      .selectFrom('translation_cache')
      .select(['format', 'source_text', 'policy_version', 'target_language'])
      .execute()
    expect(
      rows
        .filter((r) => r.source_text === 'Züge halten')
        .map((r) => r.format)
        .sort(),
    ).toEqual(['html', 'text'])

    // A second policy and another language can coexist for the same source.
    const base = await db.selectFrom('translation_cache').selectAll().executeTakeFirstOrThrow()
    const { id: _id, ...rest } = base
    await db
      .insertInto('translation_cache')
      .values({ ...rest, policy_version: 2 })
      .execute()
    await db
      .insertInto('translation_cache')
      .values({ ...rest, target_language: 'fr' })
      .execute()
    expect(await countRows('translation_cache')).toBe(rows.length + 2)
  })

  it('ignores a cache row whose stored text does not match its hash', async () => {
    const provider = new FakeProvider()
    await runPass(provider)
    await runImport([NEW])
    await runPass(provider)
    await db
      .updateTable('translation_cache')
      .set({ source_text: 'manipuliert' })
      .where('format', '=', 'text')
      .execute()

    const fresh = await byTitle('U2: Umleitung')
    expect(fresh.translation_availability.en).toBe('unavailable')
  })
})

describe('budget and provider failures', () => {
  it('stops at the per-run character budget and continues in a later run', async () => {
    const provider = new FakeProvider()
    await runPass(provider)
    await runImport([
      { name: 'a', title: 'Erste Meldung', description: 'Text A' },
      { name: 'b', title: 'Zweite Meldung', description: 'Text B' },
    ])

    const first = await runPass(provider, { maxCharsPerRun: 30 })
    expect(first.charsSent).toBeLessThanOrEqual(30)
    expect(first.unitsDeferred).toBeGreaterThan(0)

    await runPass(provider)
    const available = (await list()).filter((d) => d.translation_availability.en === 'available')
    expect(available).toHaveLength(2)
  })

  it('honours the persisted daily budget across runs', async () => {
    const provider = new FakeProvider()
    await runPass(provider)
    await runImport([NEW])
    await db
      .insertInto('translation_usage')
      .values({
        usage_date: new Date().toISOString().slice(0, 10),
        translation_provider: 'azure-ai-translator',
        chars_sent: 1_000,
        requests: 1,
      })
      .execute()

    const stats = await runPass(provider, { maxCharsPerDay: 1_000 })
    expect(stats.budgetChars).toBe(0)
    expect(provider.requests).toHaveLength(0)
  })

  it('ends the run on an outage without storing anything, and succeeds later', async () => {
    const provider = new FakeProvider()
    await runPass(provider)
    await runImport([NEW])
    const before = await canonicalSnapshot()

    for (const failure of [
      'timeout',
      'rate_limited',
      'server_error',
      'auth',
      'invalid_response',
    ] as const) {
      provider.failWith = failure
      const stats = await runPass(provider)
      expect(stats.abortedBy).toBe(failure)
      expect(stats.requests).toBe(1)
    }
    expect(await countRows('translation_cache')).toBe(0)
    expect(await countRows('translation_failures')).toBe(0)
    expect(await canonicalSnapshot()).toEqual(before)
    expect((await byTitle('U2: Umleitung')).translation_availability.en).toBe('unavailable')

    provider.failWith = null
    await runPass(provider)
    expect((await byTitle('U2: Umleitung')).translation_availability.en).toBe('available')
  })

  it('isolates a rejected input and still translates the rest of its batch', async () => {
    const provider = new FakeProvider()
    await runPass(provider)
    await runImport([
      { name: 'a', title: 'Giftige Meldung', description: 'Text A' },
      { name: 'b', title: 'Normale Meldung', description: 'Text B' },
    ])
    provider.poisonMarker = 'Giftige'

    const stats = await runPass(provider)

    expect(stats.failuresRecorded).toBe(1)
    const titles = await db.selectFrom('translation_cache').select('source_text').execute()
    expect(titles.map((t) => t.source_text)).toContain('Normale Meldung')
    expect(titles.map((t) => t.source_text)).not.toContain('Giftige Meldung')
  })

  it('rejects a structurally broken HTML result and stops retrying it after three failures', async () => {
    const provider = new FakeProvider()
    await runPass(provider)
    await runImport([
      {
        name: 'a',
        title: 'Linkmeldung',
        description: '<p>Info <a href="https://www.wienerlinien.at/info">hier</a></p>',
      },
    ])
    provider.mangle = (output, format) =>
      format === 'html'
        ? output.replace(/<a href="#oeffi-link-0">/, '<a href="https://evil.example">')
        : output

    for (let i = 0; i < 3; i++) {
      await runPass(provider)
    }
    const failure = await db
      .selectFrom('translation_failures')
      .selectAll()
      .executeTakeFirstOrThrow()
    expect(failure.failure_count).toBe(3)
    expect((await byTitle('Linkmeldung')).translation_availability.en).toBe('unavailable')

    const blocked = await runPass(provider)
    expect(blocked.unitsSkippedBlocked).toBe(1)
    expect(blocked.requests).toBe(0)
  })

  it('keeps links as links through the whole pipeline', async () => {
    const provider = new FakeProvider()
    await runPass(provider)
    await runImport([
      {
        name: 'a',
        title: 'Linkmeldung',
        description:
          '<p>Info <a href="https://www.wienerlinien.at/info">hier</a> <script>x()</script></p>',
      },
    ])
    await runPass(provider)

    const en = (await byTitle('Linkmeldung')).translations.en!
    expect(en.description_html).toContain('href="https://www.wienerlinien.at/info"')
    expect(en.description_html).toContain('>EN(hier)</a>')
    expect(en.description_html).not.toContain('script')
    expect(en.description).toBe('EN(Info )EN(hier)')
  })
})

describe('station names (policy version 2)', () => {
  it('keeps station names in the body verbatim', async () => {
    await db
      .insertInto('monitor_stations')
      .values([
        { id: 1, diva: 60200001, name: 'Schottentor', municipality: 'Wien', lat: 48.2, lon: 16.3 },
        {
          id: 2,
          diva: 60200002,
          name: 'Rathausplatz/Burgtheater',
          municipality: 'Wien',
          lat: 48.2,
          lon: 16.3,
        },
      ])
      .execute()
    await assignStationsToWien(db)
    const provider = new FakeProvider()
    await runPass(provider)
    await runImport([
      {
        name: 'a',
        title: 'Haltestellenverlegung',
        description: '<p>Haltestelle: Burgtheater</p><ul><li>Schottentor U</li></ul>',
      },
    ])
    await runPass(provider)

    expect(
      provider.inputs.some((i) => i.includes('<span class="notranslate">Schottentor</span> U')),
    ).toBe(true)
    const en = (await byTitle('Haltestellenverlegung')).translations.en!
    expect(en.description_html).toContain('<li>SchottentorEN( U)</li>')
    expect(en.description_html).toContain('EN(Haltestelle: )Burgtheater')
    expect(en.description_html).not.toContain('notranslate')
  })
  it('keeps station names in the title verbatim and stores it as a text translation', async () => {
    // Real: "U6: Neue Donau, kein Halt Richtung Floridsdorf" came back as
    // "U6: New Danube, …" (2026-11-30) — titles were sent unprotected.
    await db
      .insertInto('monitor_stations')
      .values({
        id: 1,
        diva: 60201234,
        name: 'Neue Donau',
        municipality: 'Wien',
        lat: 48.2,
        lon: 16.3,
      })
      .execute()
    await assignStationsToWien(db)
    const provider = new FakeProvider()
    await runPass(provider)
    await runImport([
      {
        name: 'a',
        title: 'U6: Neue Donau, kein Halt',
        description: '<p>Die U6 hält nicht.</p>',
      },
      { name: 'b', title: 'U1: Verspätungen', description: '<p>Polizeieinsatz.</p>' },
    ])
    await runPass(provider)

    const titleRequest = provider.requests.find((r) =>
      r.inputs.includes('U6: <span class="notranslate">Neue Donau</span>, kein Halt'),
    )
    expect(titleRequest?.format).toBe('html')
    expect(
      provider.requests.some((r) => r.format === 'text' && r.inputs.includes('U1: Verspätungen')),
    ).toBe(true)

    const en = (await byTitle('U6: Neue Donau, kein Halt')).translations.en!
    expect(en.title).toBe('EN(U6: )Neue DonauEN(, kein Halt)')
    const formats = await db
      .selectFrom('translation_cache')
      .select('format')
      .where('source_text', '=', 'U6: Neue Donau, kein Halt')
      .execute()
    expect(formats).toEqual([{ format: 'text' }])

    // a second run finds it in the cache and sends nothing
    const before = provider.requests.length
    await runPass(provider)
    expect(provider.requests.length).toBe(before)
  })
})

describe('retranslate (admin CLI)', () => {
  const STATIONS = [
    { id: 1, diva: 60200001, name: 'Schottentor', municipality: 'Wien', lat: 48.2, lon: 16.3 },
  ]
  const ENTRY = {
    name: 'a',
    title: 'Haltestellenverlegung',
    description: '<p>Haltestelle verlegt</p><ul><li>Schottentor U</li></ul>',
  }

  async function bodyRow() {
    const row = await db
      .selectFrom('translation_cache')
      .selectAll()
      .where('format', '=', 'html')
      .executeTakeFirstOrThrow()
    return row
  }

  it('re-creates an old body translation with station names protected and serves it', async () => {
    const provider = new FakeProvider()
    await runPass(provider)
    await runImport([ENTRY])
    // policy 1 without known stations: the name went through the translator
    await runPass(provider)
    const old = await bodyRow()
    expect(old.translated_text).toContain('EN(Schottentor U)')

    await db.insertInto('monitor_stations').values(STATIONS).execute()
    await assignStationsToWien(db)
    const result = await translateSingleSource(
      { db, provider, settings: SETTINGS, mediaUrlPrefix: config.MEDIA_URL_PREFIX },
      { format: old.format, text: old.source_text },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.translatedText).toContain('<li>SchottentorEN( U)</li>')
    // the dry-run part stores no translation
    expect((await findCacheRowById(db, old.id))!.translated_text).toBe(old.translated_text)

    const target = { translationProvider: provider.providerId, policyVersion: 2 }
    expect(await findConflictingCacheRow(db, old, target)).toBeNull()
    expect(
      await replaceMachineTranslation(db, old, {
        ...target,
        translatedText: result.translatedText,
      }),
    ).toBe(true)

    const updated = (await findCacheRowById(db, old.id))!
    expect(updated.policy_version).toBe(2)
    expect(updated.review_status).toBe('machine')
    expect(updated.machine_translated_text).toBe(result.translatedText)
    const en = (await byTitle('Haltestellenverlegung')).translations.en!
    expect(en.description_html).toContain('<li>SchottentorEN( U)</li>')
  })

  it('re-translates a title with station names protected', async () => {
    await db.insertInto('monitor_stations').values(STATIONS).execute()
    await assignStationsToWien(db)
    const result = await translateSingleSource(
      {
        db,
        provider: new FakeProvider(),
        settings: SETTINGS,
        mediaUrlPrefix: config.MEDIA_URL_PREFIX,
      },
      { format: 'text', text: 'U2: Schottentor, kein Halt' },
    )
    expect(result).toMatchObject({ ok: true, translatedText: 'EN(U2: )SchottentorEN(, kein Halt)' })
  })

  it('does not overwrite a row that changed after it was read', async () => {
    const provider = new FakeProvider()
    await runPass(provider)
    await runImport([ENTRY])
    await runPass(provider)
    const stale = await bodyRow()
    await applyCacheRowChange(db, stale.id, {
      translated_text: '<p>by a person</p>',
      review_status: 'human_edited',
    })

    expect(
      await replaceMachineTranslation(db, stale, {
        translationProvider: provider.providerId,
        policyVersion: 2,
        translatedText: '<p>new</p>',
      }),
    ).toBe(false)
    expect((await findCacheRowById(db, stale.id))!.translated_text).toBe('<p>by a person</p>')
  })

  it('counts against the daily budget and refuses once it is used up', async () => {
    const provider = new FakeProvider()
    await runPass(provider)
    await runImport([ENTRY])
    await runPass(provider)
    const row = await bodyRow()
    const sentBefore = provider.requests.length

    const result = await translateSingleSource(
      {
        db,
        provider,
        settings: { ...SETTINGS, maxCharsPerDay: 1 },
        mediaUrlPrefix: config.MEDIA_URL_PREFIX,
      },
      { format: row.format, text: row.source_text },
    )
    expect(result).toEqual({
      ok: false,
      reason: 'daily character budget (TRANSLATION_MAX_CHARS_PER_DAY) exhausted',
    })
    expect(provider.requests.length).toBe(sentBefore)
  })

  it('finds the row that would collide on the cache key', async () => {
    const provider = new FakeProvider()
    await runPass(provider)
    await runImport([ENTRY])
    await runPass(provider)
    await runPass(provider, { policyVersion: 2 }) // no-op: existing row counts as done
    const row = await bodyRow()
    const [copy] = await db
      .insertInto('translation_cache')
      .values({
        translation_provider: row.translation_provider,
        policy_version: 2,
        source_language: row.source_language,
        target_language: row.target_language,
        format: row.format,
        source_hash: row.source_hash,
        source_text: row.source_text,
        translated_text: row.translated_text,
        machine_translated_text: row.machine_translated_text,
        source_char_count: row.source_char_count,
      })
      .returning('id')
      .execute()
    expect(
      await findConflictingCacheRow(db, row, {
        translationProvider: row.translation_provider,
        policyVersion: 2,
      }),
    ).toBe(copy!.id)
  })
})

describe('public API', () => {
  async function translatedNew(): Promise<void> {
    const provider = new FakeProvider()
    await runPass(provider)
    await runImport([NEW])
    await runPass(provider)
  }

  it('never serves a stale translation after the German text changed', async () => {
    await translatedNew()
    await runImport([{ ...NEW, description: 'Die Linie fährt wieder regulär.' }])

    const detail = await byTitle('U2: Umleitung')
    expect(detail.description).toBe('Die Linie fährt wieder regulär.')
    expect(detail.translations).toEqual({})
    expect(detail.translation_availability.en).toBe('unavailable')
  })

  it('never serves a partial translation (title without body)', async () => {
    await translatedNew()
    await db.deleteFrom('translation_cache').where('format', '=', 'html').execute()

    const detail = await byTitle('U2: Umleitung')
    expect(detail.translations).toEqual({})
    expect(detail.translation_availability.en).toBe('unavailable')
  })

  it('never sends an elevator title (the station name) to the translator, and serves it verbatim', async () => {
    const provider = new FakeProvider()
    await runPass(provider)
    await runImport([
      {
        name: 'elevator-1',
        title: 'Karlsplatz',
        description: 'Aufzug außer Betrieb.',
        categoryId: 1,
        noTime: true,
      },
    ])
    await runPass(provider)

    expect(provider.inputs).not.toContain('Karlsplatz')
    expect(provider.inputs.some((i) => i.includes('Aufzug außer Betrieb.'))).toBe(true)

    const detail = await byTitle('Karlsplatz')
    expect(detail.translation_availability.en).toBe('available')
    expect(detail.translations.en).toMatchObject({
      title: 'Karlsplatz',
      description: 'EN(Aufzug außer Betrieb.)',
    })
  })

  it('withholds a suppressed translation and reports it as withdrawn', async () => {
    await translatedNew()
    const html = await db
      .selectFrom('translation_cache')
      .select('id')
      .where('format', '=', 'html')
      .executeTakeFirstOrThrow()
    await applyCacheRowChange(db, html.id, { quality_status: 'suppressed' })

    const detail = await byTitle('U2: Umleitung')
    expect(detail.translations).toEqual({})
    expect(detail.translation_availability.en).toBe('withdrawn')
  })

  it('serves a flagged translation, marked as flagged', async () => {
    await translatedNew()
    const title = await db
      .selectFrom('translation_cache')
      .select('id')
      .where('format', '=', 'text')
      .executeTakeFirstOrThrow()
    await applyCacheRowChange(db, title.id, { quality_status: 'flagged' })

    const detail = await byTitle('U2: Umleitung')
    expect(detail.translations.en?.provenance.quality_status).toBe('flagged')
  })

  it('serves a human edit and never overwrites it with a later machine run', async () => {
    await translatedNew()
    const title = await db
      .selectFrom('translation_cache')
      .select('id')
      .where('format', '=', 'text')
      .executeTakeFirstOrThrow()
    await applyCacheRowChange(db, title.id, {
      translated_text: 'U2: Diversion',
      review_status: 'human_edited',
    })
    await db.updateTable('translation_cache').set({ review_status: 'human_edited' }).execute()

    await runPass(new FakeProvider(), { policyVersion: 2 })

    const detail = await byTitle('U2: Umleitung')
    expect(detail.translations.en?.title).toBe('U2: Diversion')
    expect(detail.translations.en?.provenance.review_status).toBe('human_edited')
    const stored = await db
      .selectFrom('translation_cache')
      .select(['translated_text', 'machine_translated_text'])
      .where('id', '=', title.id)
      .executeTakeFirstOrThrow()
    expect(stored).toEqual({
      translated_text: 'U2: Diversion',
      machine_translated_text: 'EN(U2: Umleitung)',
    })
  })

  it('does not carry a human edit over to a changed German source', async () => {
    await translatedNew()
    await db
      .updateTable('translation_cache')
      .set({ translated_text: 'Human', review_status: 'human_edited' })
      .where('format', '=', 'html')
      .execute()
    await runImport([{ ...NEW, description: 'Neuer Text.' }])
    await runPass(new FakeProvider())

    const detail = await byTitle('U2: Umleitung')
    expect(detail.translations.en?.description).toBe('EN(Neuer Text.)')
    expect(detail.translations.en?.provenance.review_status).toBe('machine')
  })

  it('uses the same contract on the monitor station endpoint, with the terse station suffix in both languages', async () => {
    await db
      .insertInto('monitor_stations')
      .values({
        id: 1,
        diva: 60200001,
        name: 'Schottentor',
        municipality: 'Wien',
        lat: 48.2,
        lon: 16.3,
      })
      .execute()
    await assignStationsToWien(db)
    await db
      .insertInto('monitor_platforms')
      .values({
        id: 10,
        station_id: 1,
        rbl: 1234,
        line_name: 'U2',
        direction: 'H',
        sort_order: 1,
        platform_label: '1',
        lat: 48.2,
        lon: 16.3,
      })
      .execute()
    const provider = new FakeProvider()
    await runPass(provider)
    await runImport([
      {
        name: 'terse',
        title: 'Züge halten',
        description: 'Züge halten',
        relatedLines: ['U2'],
        relatedStops: [1234],
      },
    ])
    await runPass(provider)
    expect(provider.inputs.join('|')).not.toContain('Schottentor')

    const res = await app().request('/v1/monitor/stations/1/disruptions')
    expect(res.status).toBe(200)
    const [disruption] = ((await res.json()) as { data: PublicDisruption[] }).data
    expect(disruption!.description).toBe('Züge halten (Schottentor)')
    expect(disruption!.translations.en?.description).toBe('EN(Züge halten) (Schottentor)')
    expect(disruption!.translation_availability.en).toBe('available')
  })
})

describe('regression', () => {
  it('changes nothing about the canonical German data', async () => {
    await runImport([OLD])
    await runPass(new FakeProvider())
    await runImport([OLD, NEW, { name: 'c', title: 'U3: Störung', description: '<p>Kurz</p>' }])

    const before = await canonicalSnapshot()
    await runPass(new FakeProvider())
    expect(await canonicalSnapshot()).toEqual(before)

    // And a following import behaves exactly as without translation.
    const outcome = await runImport([
      OLD,
      NEW,
      { name: 'c', title: 'U3: Störung', description: '<p>Kurz</p>' },
    ])
    expect(outcome).toBe('success')
  })

  it('loads translations with a constant number of queries, independent of page size (no N+1)', async () => {
    const provider = new FakeProvider()
    await runPass(provider)
    await runImport(
      Array.from({ length: 20 }, (_, i) => ({
        name: `n${i}`,
        title: `Meldung ${i}`,
        description: `Text ${i}`,
      })),
    )
    await runPass(provider)

    let queries = 0
    const counting = createDb(config, { max: 1 })
    const countingDb = counting.withPlugin({
      transformQuery: (args) => {
        queries++
        return args.node
      },
      transformResult: async (args) => args.result,
    })
    try {
      const small = await listDisruptions(countingDb, { page: 1, perPage: 1 })
      const smallQueries = queries
      queries = 0
      const large = await listDisruptions(countingDb, { page: 1, perPage: 20 })
      expect(small.items[0]!.translations?.availability).toBe('available')
      expect(large.items.every((item) => item.translations?.availability === 'available')).toBe(
        true,
      )
      expect(queries).toBe(smallQueries)
    } finally {
      await closeDb(counting)
    }
  })

  it('never logs the Azure key, even when Azure rejects it', async () => {
    const key = 'integration-secret-azure-key'
    let logged = ''
    const logger = pino(
      { level: 'trace' },
      new Writable({
        write(chunk, _encoding, callback) {
          logged += String(chunk)
          callback()
        },
      }),
    )
    await runPass(new FakeProvider())
    await runImport([NEW])
    const azure = new AzureTranslatorClient(
      {
        endpoint: 'https://beispiel.cognitiveservices.azure.com/translator/text/v3.0',
        subscriptionKey: key,
        region: 'westeurope',
        timeoutMs: 1_000,
        maxBytes: 1024 * 1024,
        batchSize: 25,
      },
      (async () => new Response('{"error":{"code":401000}}', { status: 401 })) as typeof fetch,
    )
    const stats = await runPass(azure, {}, logger)

    expect(stats.abortedBy).toBe('auth')
    expect(logged).toContain('translation provider unavailable')
    expect(logged).not.toContain(key)
  })
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { XMLParser } from 'fast-xml-parser'
import { sql } from 'kysely'
import type { Kysely } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import pino from 'pino'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../../src/app/app.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB, DisruptionKind } from '../../src/platform/database/types.js'
import { loadTestConfig } from './helpers/test-config.js'

/**
 * GET /v1/feeds/disruptions.{rss,atom} (issue #39, ADR-0036): only
 * disruptions happening right now make it into the feed. The lifecycle rule
 * itself (ADR-0035) is covered in wiener-linien-import.integration.test.ts;
 * this checks the feed's own narrowing on top of it.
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

const config = loadTestConfig()
let db: Kysely<DB>

const HOUR_MS = 60 * 60 * 1000
const parser = new XMLParser({
  ignoreAttributes: false,
  isArray: (name) => name === 'item' || name === 'entry',
})

async function insertDisruption(
  publicId: string,
  options: {
    kind?: DisruptionKind
    isNews?: boolean
    status?: 'active' | 'deleted'
    startTime?: Date | null
    providerId?: string
    providerMeta?: Record<string, unknown>
  } = {},
): Promise<void> {
  const operator = await db
    .selectFrom('operators')
    .select('id')
    .where('slug', '=', 'wiener-linien')
    .executeTakeFirstOrThrow()
  await db
    .insertInto('disruptions')
    .values({
      public_id: publicId,
      provider_id: options.providerId ?? 'wiener-linien',
      operator_id: operator.id,
      category_id: -1,
      kind: options.kind ?? 'disruption',
      classifier_version: 1,
      is_news: options.isNews ?? false,
      is_stop_change: false,
      status: options.status ?? 'active',
      title: `Titel ${publicId}`,
      description: 'Beschreibung',
      description_html: '<p>Beschreibung <img src="/v1/media/bild.jpg"></p>',
      start_time:
        options.startTime === undefined ? new Date(Date.now() - HOUR_MS) : options.startTime,
      content_hash: publicId,
      grouping_key: publicId,
      ...(options.providerMeta ? { provider_meta: JSON.stringify(options.providerMeta) } : {}),
    })
    .execute()
}

function createTestApp(options: { oebbEnabled?: boolean } = {}) {
  return createApp({
    db,
    logger: pino({ level: 'silent' }),
    oebbEnabled: options.oebbEnabled,
    feeds: { siteUrl: 'https://wien.xn--ffi-rna.at', apiUrl: 'https://api.example.test' },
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
  await sql`TRUNCATE TABLE external_references, disruptions RESTART IDENTITY CASCADE`.execute(db)
})

describe('GET /v1/feeds/disruptions.rss', () => {
  it('contains only disruptions that are active, current and already started', async () => {
    await insertDisruption('laufend')
    await insertDisruption('ohne-start', { startTime: null })
    await insertDisruption('bauarbeiten-laufend', { kind: 'construction' })
    await insertDisruption('geplant', { startTime: new Date(Date.now() + 24 * HOUR_MS) })
    await insertDisruption('beendet', { status: 'deleted' })
    await insertDisruption('aufzug', { kind: 'elevator' })
    await insertDisruption('news', { isNews: true })
    await insertDisruption('oebb-ausgeblendet', { providerId: 'oebb' })

    // Explizites Opt-out (ADR-0026): ÖBB bleibt draußen. Seit ADR-0042 ist ÖBB
    // standardmäßig sichtbar, siehe den Test darunter.
    const res = await createTestApp({ oebbEnabled: false }).request('/v1/feeds/disruptions.rss')

    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/rss+xml; charset=utf-8')
    const items = parser.parse(await res.text()).rss.channel.item as Array<{ link: string }>
    expect(items.map((i) => i.link).sort()).toEqual([
      'https://wien.xn--ffi-rna.at/stoerung/bauarbeiten-laufend/',
      'https://wien.xn--ffi-rna.at/stoerung/laufend/',
      'https://wien.xn--ffi-rna.at/stoerung/ohne-start/',
    ])
  })

  it('includes ÖBB by default, with a source notice linking the original message (ADR-0042)', async () => {
    await insertDisruption('oebb-baustelle', {
      providerId: 'oebb',
      providerMeta: { url: 'https://www.unsereoebb.at/verkehrsmeldungen/baustelle_a1' },
    })

    const res = await createTestApp().request('/v1/feeds/disruptions.rss')

    expect(res.status).toBe(200)
    const items = parser.parse(await res.text()).rss.channel.item as
      { link: string; description: string } | Array<{ link: string; description: string }>
    const [item] = Array.isArray(items) ? items : [items]
    expect(item?.link).toBe('https://wien.xn--ffi-rna.at/stoerung/oebb-baustelle/')
    expect(item?.description).toContain(
      '<a href="https://www.unsereoebb.at/verkehrsmeldungen/baustelle_a1">Originalmeldung</a>',
    )
  })

  it('makes mirrored media URLs absolute against the configured API origin', async () => {
    await insertDisruption('laufend')

    const body = await (await createTestApp().request('/v1/feeds/disruptions.rss')).text()

    expect(body).toContain('src=&quot;https://api.example.test/v1/media/bild.jpg&quot;')
  })

  it('answers a matching If-None-Match with 304 and a changed feed with a new ETag', async () => {
    await insertDisruption('laufend')
    const app = createTestApp()

    const first = await app.request('/v1/feeds/disruptions.rss')
    const etag = first.headers.get('ETag')
    expect(etag).toMatch(/^"[0-9a-f]{40}"$/)
    expect(first.headers.get('Cache-Control')).toBe('public, max-age=60')

    const second = await app.request('/v1/feeds/disruptions.rss', {
      headers: { 'If-None-Match': etag ?? '' },
    })
    expect(second.status).toBe(304)

    await insertDisruption('neu')
    const third = await app.request('/v1/feeds/disruptions.rss', {
      headers: { 'If-None-Match': etag ?? '' },
    })
    expect(third.status).toBe(200)
    expect(third.headers.get('ETag')).not.toBe(etag)
  })
})

describe('GET /v1/feeds/disruptions.atom', () => {
  it('serves the same selection as Atom', async () => {
    await insertDisruption('laufend')
    await insertDisruption('geplant', { startTime: new Date(Date.now() + 24 * HOUR_MS) })

    const res = await createTestApp().request('/v1/feeds/disruptions.atom')

    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/atom+xml; charset=utf-8')
    const feed = parser.parse(await res.text()).feed
    expect(feed.entry).toHaveLength(1)
    expect(feed.entry[0].id).toBe('https://wien.xn--ffi-rna.at/stoerung/laufend/')
    expect(feed.link[0]['@_href']).toBe('https://api.example.test/v1/feeds/disruptions.atom')
  })
})

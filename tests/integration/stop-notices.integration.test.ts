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

import { createApp } from '../../src/app/app.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { loadTestConfig } from './helpers/test-config.js'

/**
 * `stop_notice` (ADR-0044, Nachtrag 2026-11-16) against a real PostgreSQL: a
 * notice belongs to the related disruption it is about, nearby stops or
 * similar wording alone link nothing, and the field is `null` for everything
 * that is not an active stop notice. The fixture follows the live feed of
 * 2026-11-15: track works in Floridsdorf, a notice at a nearby stop without
 * a cause, and unrelated works at Praterstern sharing one time window.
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

const START = new Date('2026-11-13T00:00:12+01:00')
const END = new Date('2099-11-15T23:59:59+01:00')

interface StopNotice {
  group: string
  mentioned_lines: string[]
}
interface Item {
  id: string
  stop_notice: StopNotice | null
}

function app() {
  return createApp({ db, logger: pino({ level: 'silent' }) })
}

async function listById(query = 'status=all&per_page=100'): Promise<Map<string, Item>> {
  const res = await app().request(`/v1/disruptions?${query}`)
  expect(res.status).toBe(200)
  const body = (await res.json()) as { data: Item[] }
  return new Map(body.data.map((item) => [item.id, item]))
}

async function insertStation(id: number, name: string, lat: number, lon: number, rbl: number) {
  await db
    .insertInto('monitor_stations')
    .values({ id, diva: 60200000 + id, name, municipality: 'Wien', lat, lon })
    .execute()
  await db
    .insertInto('monitor_platforms')
    .values({
      id: rbl,
      station_id: id,
      rbl,
      line_name: '25',
      direction: 'H',
      sort_order: 1,
      platform_label: null,
      wl_line_id: null,
      pattern_id: null,
      lat,
      lon,
    })
    .execute()
}

async function insertNotice(options: {
  publicId: string
  title: string
  rbls: number[]
  categoryId?: number
  isNews?: boolean
  status?: 'active' | 'deleted'
  startTime?: Date
}): Promise<void> {
  const operator = await db
    .selectFrom('operators')
    .select('id')
    .where('slug', '=', 'wiener-linien')
    .executeTakeFirstOrThrow()
  await db
    .insertInto('disruptions')
    .values({
      public_id: options.publicId,
      provider_id: 'wiener-linien',
      operator_id: operator.id,
      category_id: options.categoryId ?? 3,
      kind: 'disruption',
      classifier_version: 1,
      is_news: options.isNews ?? false,
      is_stop_change: false,
      status: options.status ?? 'active',
      deleted_at: options.status === 'deleted' ? new Date() : null,
      title: options.title,
      description: options.title,
      description_html: '',
      start_time: options.startTime ?? START,
      end_time: END,
      content_hash: options.publicId,
      grouping_key: options.publicId,
      provider_meta: JSON.stringify({ relatedStops: options.rbls }),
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
  if (error) throw error
})

afterAll(async () => {
  await closeDb(db)
})

beforeEach(async () => {
  await sql`TRUNCATE TABLE monitor_platforms, monitor_station_legacy_ids, monitor_stations, disruption_member_state, external_references, disruption_impacts, disruptions, lines RESTART IDENTITY CASCADE`.execute(
    db,
  )
  const operator = await db
    .selectFrom('operators')
    .select('id')
    .where('slug', '=', 'wiener-linien')
    .executeTakeFirstOrThrow()
  await db
    .insertInto('lines')
    .values(
      ['25', '26', '26E'].map((name) => ({
        operator_id: operator.id,
        name,
        mode_id: null,
        color: null,
      })),
    )
    .execute()

  // Categories come from the import; this test inserts rows directly.
  await db
    .insertInto('categories')
    .values([
      { id: 2, group_id: null, name: 'stoerunglang', title: 'Störung Lang', short_name: null },
      { id: 3, group_id: null, name: 'stoerungkurz', title: 'Störung Kurz', short_name: null },
    ])
    .onConflict((oc) => oc.column('id').doNothing())
    .execute()

  await insertStation(1, 'Floridsdorf', 48.2566, 16.4003, 2343)
  await insertStation(2, 'Hoßplatz', 48.2553, 16.4054, 2380)
  await insertStation(3, 'Praterstern', 48.2185, 16.3921, 3886)

  await insertNotice({
    publicId: 'gleisbau-25',
    title: '25: Gleisbauarbeiten',
    rbls: [],
    categoryId: 2,
  })
  await insertNotice({
    publicId: 'linien-25-26',
    title: 'Gleisbauarbeiten\nLinien 25 und 26 Betrieb ab Josef-Baumann-Gasse',
    rbls: [2343],
  })
  await insertNotice({
    publicId: 'busse-hossplatz',
    title: 'Busse halten\nHoßplatz 11',
    rbls: [2380],
  })
  await insertNotice({
    publicId: 'ersatzbus',
    title: 'Gleisbauarbeiten\nErsatzbus 26E hält Karl-Waldbrunner-Platz',
    rbls: [2343],
  })
  await insertNotice({
    publicId: 'prater',
    title: 'Bauarbeiten\nBetrieb ab Vivariumstraße 2',
    rbls: [3886],
  })
  await insertNotice({
    publicId: 'unknown-stop',
    title: 'Sperre Bahnsteig Richtung Floridsdorf',
    rbls: [9999],
  })
  await insertNotice({ publicId: 'long', title: '25: Falschparker', rbls: [2343], categoryId: 2 })
  await insertNotice({
    publicId: 'news',
    title: 'Linie 25 fährt anders',
    rbls: [2343],
    isNews: true,
  })
  await insertNotice({
    publicId: 'ended',
    title: 'Busse halten\nHoßplatz 11',
    rbls: [2380],
    status: 'deleted',
  })
})

async function addImpact(publicId: string, lineName: string): Promise<void> {
  const disruption = await db
    .selectFrom('disruptions')
    .select('id')
    .where('public_id', '=', publicId)
    .executeTakeFirstOrThrow()
  const line = await db
    .selectFrom('lines')
    .select('id')
    .where('name', '=', lineName)
    .executeTakeFirstOrThrow()
  await db
    .insertInto('disruption_impacts')
    .values({
      disruption_id: disruption.id,
      line_id: line.id,
      precision: 'line',
      sort_order: 0,
      kind_meta: null,
    })
    .execute()
}

interface RelatedItem {
  id: string
  related: Array<{ id: string; shared_causes: string[] }>
}

describe('related: phases of one incident (ADR-0040, Nachtrag)', () => {
  it('links same start, title and lines without a recognised cause, but never stop notices', async () => {
    // Two phases of "25: Betriebsstörung" (category 2) …
    await insertNotice({
      publicId: 'phase-1',
      title: '25: Betriebsstörung',
      rbls: [],
      categoryId: 2,
    })
    await insertNotice({
      publicId: 'phase-2',
      title: '25: Betriebsstörung',
      rbls: [],
      categoryId: 2,
    })
    // … and two stop notices with the same text on the same line at the same start.
    await insertNotice({ publicId: 'halt-1', title: 'Züge halten', rbls: [2343] })
    await insertNotice({ publicId: 'halt-2', title: 'Züge halten', rbls: [2380] })
    for (const id of ['phase-1', 'phase-2', 'halt-1', 'halt-2']) {
      await addImpact(id, '25')
    }

    const res = await app().request('/v1/disruptions?status=active&per_page=100')
    const body = (await res.json()) as { data: RelatedItem[] }
    const byId = new Map(body.data.map((item) => [item.id, item]))

    expect(byId.get('phase-1')?.related).toEqual([
      expect.objectContaining({ id: 'phase-2', shared_causes: [] }),
    ])
    expect(byId.get('phase-2')?.related.map((r) => r.id)).toEqual(['phase-1'])
    expect(byId.get('halt-1')?.related).toEqual([])
    expect(byId.get('halt-2')?.related).toEqual([])
  })
})

describe('stop_notice (ADR-0044)', () => {
  beforeEach(async () => {
    for (const id of ['gleisbau-25', 'linien-25-26', 'ersatzbus', 'busse-hossplatz']) {
      await addImpact(id, '25')
    }
  })

  it('attaches notices to the disruption they are about and nothing else', async () => {
    const items = await listById()

    expect(items.get('linien-25-26')?.stop_notice).toEqual({
      group: 'gleisbau-25',
      mentioned_lines: ['25', '26'],
    })
    expect(items.get('ersatzbus')?.stop_notice).toEqual({
      group: 'gleisbau-25',
      mentioned_lines: ['26E'],
    })
    // Same line, 400 m from Floridsdorf, same window — but no cause: on its own.
    expect(items.get('busse-hossplatz')?.stop_notice).toEqual({
      group: 'busse-hossplatz',
      mentioned_lines: [],
    })
    expect(items.get('prater')?.stop_notice).toEqual({ group: 'prater', mentioned_lines: [] })
    expect(items.get('unknown-stop')?.stop_notice).toEqual({
      group: 'unknown-stop',
      mentioned_lines: [],
    })
    // The disruption itself is no stop notice.
    expect(items.get('gleisbau-25')?.stop_notice).toBeNull()
  })

  it('is null for other categories, news and ended notices', async () => {
    const items = await listById()

    expect(items.get('long')?.stop_notice).toBeNull()
    expect(items.get('news')?.stop_notice).toBeNull()
    expect(items.get('ended')?.stop_notice).toBeNull()
  })

  it('does not depend on the page a notice or its disruption is on', async () => {
    const groups = new Set<string>()
    for (let page = 1; page <= 10; page++) {
      const items = await listById(`status=active&per_page=1&page=${page}`)
      for (const item of items.values()) {
        if (['linien-25-26', 'ersatzbus'].includes(item.id)) {
          groups.add(item.stop_notice?.group ?? 'missing')
        }
      }
    }
    expect([...groups]).toEqual(['gleisbau-25'])
  })

  it('carries the same value on the detail endpoint', async () => {
    const res = await app().request('/v1/disruptions/ersatzbus')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: Item }
    expect(body.data.stop_notice).toEqual({ group: 'gleisbau-25', mentioned_lines: ['26E'] })

    const other = await app().request('/v1/disruptions/long')
    expect(((await other.json()) as { data: Item }).data.stop_notice).toBeNull()
  })
})

describe('stop notices without a message (ADR-0044, Nachtrag 2026-12-02)', () => {
  it('points a later notice of the same incident at the first one', async () => {
    // Line 27 on 2026-12-02 (here line 26): two display texts of one power
    // failure, 31 s apart, no line-wide message.
    const first = new Date('2026-11-13T13:58:59Z')
    await insertNotice({
      publicId: 'strom-1',
      title: 'Fahrtbehinderung\nwegen Stromstörung',
      rbls: [],
      startTime: first,
    })
    await insertNotice({
      publicId: 'strom-2',
      title: 'Stromstörung\nBetrieb ab Nordbrücke',
      rbls: [],
      startTime: new Date(first.getTime() + 31_000),
    })
    await insertNotice({
      publicId: 'strom-spaet',
      title: 'Fahrtbehinderung\nwegen Stromstörung',
      rbls: [],
      startTime: new Date(first.getTime() + 15 * 60_000),
    })
    for (const id of ['strom-1', 'strom-2', 'strom-spaet']) await addImpact(id, '26')

    const items = await listById()
    expect(items.get('strom-1')?.stop_notice?.group).toBe('strom-1')
    expect(items.get('strom-2')?.stop_notice?.group).toBe('strom-1')
    // More than ten minutes after the first: its own event.
    expect(items.get('strom-spaet')?.stop_notice?.group).toBe('strom-spaet')
  })
})

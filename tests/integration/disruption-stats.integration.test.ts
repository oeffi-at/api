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
import { assignStationsToWien } from './helpers/station-regions.js'

/**
 * GET /v1/disruptions/stats (ADR-0043) against a real PostgreSQL: counting
 * window, type derivation, Vienna-local zero-filled timeline, top lines and
 * the line/type/station filters.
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
let line18: number
let line11A: number

// March 2025 in Vienna: starts at +01:00, ends at +02:00 (DST on 30 March).
const WINDOW = 'from=2025-03-01T00:00:00%2B01:00&to=2025-04-01T00:00:00%2B02:00'

interface Stats {
  data: {
    total: number
    by_type: Array<{ type: string; count: number }>
    timeline: Array<{ bucket_start: string; count: number }>
    top_lines: Array<{ line: { id: number; name: string }; count: number }>
  }
  meta: { from: string; to: string; interval: string; timezone: string }
}

function createTestApp(options: { oebbEnabled?: boolean } = {}) {
  return createApp({ db, logger: pino({ level: 'silent' }), oebbEnabled: options.oebbEnabled })
}

async function getStats(
  query: string,
  options: { oebbEnabled?: boolean } = {},
): Promise<{ status: number; body: Stats }> {
  const res = await createTestApp(options).request(`/v1/disruptions/stats?${query}`)
  return { status: res.status, body: (await res.json()) as Stats }
}

function countsByType(body: Stats): Record<string, number> {
  return Object.fromEntries(body.data.by_type.map((entry) => [entry.type, entry.count]))
}

async function insertLine(name: string): Promise<number> {
  const operator = await db
    .selectFrom('operators')
    .select('id')
    .where('slug', '=', 'wiener-linien')
    .executeTakeFirstOrThrow()
  const row = await db
    .insertInto('lines')
    .values({ operator_id: operator.id, name, mode_id: null, color: null })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

async function insertDisruption(options: {
  publicId: string
  startTime: Date | null
  firstSeenAt?: Date
  lineIds?: number[]
  relatedStops?: number[]
  kind?: 'disruption' | 'construction' | 'elevator'
  isNews?: boolean
  isStopChange?: boolean
  status?: 'active' | 'deleted'
  providerId?: string
}): Promise<void> {
  const operator = await db
    .selectFrom('operators')
    .select('id')
    .where('slug', '=', 'wiener-linien')
    .executeTakeFirstOrThrow()
  const disruption = await db
    .insertInto('disruptions')
    .values({
      public_id: options.publicId,
      provider_id: options.providerId ?? 'wiener-linien',
      operator_id: operator.id,
      category_id: -1,
      kind: options.kind ?? 'disruption',
      classifier_version: 1,
      is_news: options.isNews ?? false,
      is_stop_change: options.isStopChange ?? false,
      status: options.status ?? 'active',
      title: options.publicId,
      description: '',
      description_html: '',
      start_time: options.startTime,
      ...(options.firstSeenAt ? { first_seen_at: options.firstSeenAt } : {}),
      content_hash: options.publicId,
      grouping_key: options.publicId,
      provider_meta: JSON.stringify({ relatedStops: options.relatedStops ?? [] }),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  for (const [index, lineId] of (options.lineIds ?? []).entries()) {
    await db
      .insertInto('disruption_impacts')
      .values({
        disruption_id: disruption.id,
        line_id: lineId,
        precision: 'line',
        sort_order: index,
        kind_meta: null,
      })
      .execute()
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
  await sql`TRUNCATE TABLE monitor_platforms, monitor_station_legacy_ids, monitor_stations, disruption_impacts, disruptions, lines RESTART IDENTITY CASCADE`.execute(
    db,
  )
  line18 = await insertLine('18')
  line11A = await insertLine('11A')

  // Station 1 is served by line 18 only, platforms RBL 1234/1235.
  await db
    .insertInto('monitor_stations')
    .values({ id: 1, diva: 1, name: 'Teststation', municipality: 'Wien', lat: 48.2, lon: 16.3 })
    .execute()
  await assignStationsToWien(db)
  await db
    .insertInto('monitor_platforms')
    .values([
      {
        id: 10,
        station_id: 1,
        rbl: 1234,
        line_name: '18',
        direction: 'H',
        sort_order: 1,
        platform_label: '1',
        lat: 48.2,
        lon: 16.3,
      },
      {
        id: 11,
        station_id: 1,
        rbl: 1235,
        line_name: '18',
        direction: 'R',
        sort_order: 2,
        platform_label: '2',
        lat: 48.2,
        lon: 16.3,
      },
    ])
    .execute()

  // A: acute, line 18 — 00:30 Vienna on 1 March is still 28 February in UTC.
  await insertDisruption({
    publicId: 'a-acute',
    startTime: new Date('2025-02-28T23:30:00Z'),
    lineIds: [line18],
  })
  // B: construction on 18 and 11A, already ended (deleted) — still counts.
  await insertDisruption({
    publicId: 'b-construction',
    startTime: new Date('2025-03-10T10:00:00Z'),
    lineIds: [line18, line11A],
    kind: 'construction',
    status: 'deleted',
  })
  // C: elevator at RBL 1234 without line and start — counted by first_seen_at.
  await insertDisruption({
    publicId: 'c-elevator',
    startTime: null,
    firstSeenAt: new Date('2025-03-15T08:00:00Z'),
    relatedStops: [1234],
    kind: 'elevator',
  })
  // D: stop change on 11A, after the DST switch.
  await insertDisruption({
    publicId: 'd-stop-change',
    startTime: new Date('2025-03-31T12:00:00Z'),
    lineIds: [line11A],
    kind: 'construction',
    isStopChange: true,
  })
  // E: news item on 18 — `planned`.
  await insertDisruption({
    publicId: 'e-planned',
    startTime: new Date('2025-03-20T09:00:00Z'),
    lineIds: [line18],
    isNews: true,
  })
  // F: acute on 18, but naming another station's stop.
  await insertDisruption({
    publicId: 'f-other-stop',
    startTime: new Date('2025-03-21T09:00:00Z'),
    lineIds: [line18],
    relatedStops: [9999],
  })
  // G: ÖBB, no line.
  await insertDisruption({
    publicId: 'g-oebb',
    startTime: new Date('2025-03-05T09:00:00Z'),
    providerId: 'oebb',
  })
  // H: outside the window.
  await insertDisruption({
    publicId: 'h-outside',
    startTime: new Date('2025-04-02T09:00:00Z'),
    lineIds: [line18],
  })
})

describe('GET /v1/disruptions/stats', () => {
  it('counts every disruption begun in the window, active and ended, by type', async () => {
    const { status, body } = await getStats(WINDOW)

    expect(status).toBe(200)
    expect(body.data.total).toBe(7)
    expect(body.data.by_type).toEqual([
      { type: 'acute', count: 3 },
      { type: 'construction', count: 1 },
      { type: 'elevator', count: 1 },
      { type: 'stop_change', count: 1 },
      { type: 'planned', count: 1 },
    ])
    expect(body.meta).toEqual({
      from: '2025-02-28T23:00:00.000Z',
      to: '2025-03-31T22:00:00.000Z',
      interval: 'day',
      timezone: 'Europe/Vienna',
    })
  })

  it('returns a zero-filled timeline in Vienna days, across the DST switch', async () => {
    const { body } = await getStats(`${WINDOW}&interval=day`)
    const timeline = body.data.timeline

    expect(timeline).toHaveLength(31)
    expect(timeline[0]).toEqual({ bucket_start: '2025-02-28T23:00:00.000Z', count: 1 })
    expect(timeline[1]).toEqual({ bucket_start: '2025-03-01T23:00:00.000Z', count: 0 })
    expect(timeline[30]).toEqual({ bucket_start: '2025-03-30T22:00:00.000Z', count: 1 })
    expect(timeline.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(7)
  })

  it('starts weekly buckets on the Monday before the window', async () => {
    const { body } = await getStats(`${WINDOW}&interval=week`)

    expect(body.meta.interval).toBe('week')
    expect(body.data.timeline[0]).toEqual({ bucket_start: '2025-02-23T23:00:00.000Z', count: 1 })
    expect(body.data.timeline.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(7)
  })

  it('ranks the most affected lines', async () => {
    const { body } = await getStats(WINDOW)

    expect(body.data.top_lines.map((entry) => [entry.line.name, entry.count])).toEqual([
      ['18', 4],
      ['11A', 2],
    ])
    expect((await getStats(`${WINDOW}&top_lines=1`)).body.data.top_lines).toHaveLength(1)
  })

  it('filters by lines and ranks only those lines', async () => {
    const { body } = await getStats(`${WINDOW}&line_ids=${line18}`)

    expect(body.data.total).toBe(4)
    expect(body.data.top_lines.map((entry) => [entry.line.name, entry.count])).toEqual([['18', 4]])
  })

  it('filters by type', async () => {
    const { body } = await getStats(`${WINDOW}&type=construction,stop_change`)

    expect(body.data.total).toBe(2)
    expect(countsByType(body)).toMatchObject({ construction: 1, stop_change: 1, acute: 0 })
  })

  it('filters by station: own stops plus line-wide messages on its lines', async () => {
    const { status, body } = await getStats(`${WINDOW}&station_id=1`)

    expect(status).toBe(200)
    // A, B, E line-wide on 18; C names RBL 1234. Not D (11A), F (other stop), G (ÖBB).
    expect(body.data.total).toBe(4)
    expect(countsByType(body)).toMatchObject({
      acute: 1,
      construction: 1,
      elevator: 1,
      planned: 1,
      stop_change: 0,
    })
  })

  it('answers 404 for an unknown station', async () => {
    const res = await createTestApp().request(`/v1/disruptions/stats?${WINDOW}&station_id=999`)
    expect(res.status).toBe(404)
  })

  it('GET /v1/disruptions filters by station and type like the statistics (ADR-0054, S8)', async () => {
    const list = async (query: string) => {
      const res = await createTestApp().request(`/v1/disruptions?status=all&per_page=100&${query}`)
      return { status: res.status, body: (await res.json()) as { data: Array<{ id: string }> } }
    }
    const station = await list('station_id=1')
    expect(station.status).toBe(200)
    // Like the statistics (A, B, C, E), plus h-outside: the list has no time window here.
    expect(station.body.data.map((d) => d.id).sort()).toEqual([
      'a-acute',
      'b-construction',
      'c-elevator',
      'e-planned',
      'h-outside',
    ])
    expect((await list('type=construction,stop_change')).body.data).toHaveLength(2)
    expect((await list('station_id=1&type=elevator')).body.data).toHaveLength(1)
    expect((await list('station_id=999')).status).toBe(404)
    expect((await list('station_id=1&provider=oebb')).status).toBe(400)
    expect((await list(`station_id=1&line_ids=${line18}`)).status).toBe(400)
    expect((await list('type=unbekannt')).status).toBe(400)
  })

  it('leaves out a disabled provider', async () => {
    const { body } = await getStats(WINDOW, { oebbEnabled: false })

    expect(body.data.total).toBe(6)
    expect(countsByType(body).acute).toBe(2)
  })

  it('429s once a single client exceeds the per-window rate limit', async () => {
    const app = createTestApp()
    const responses: Response[] = []
    for (let i = 0; i < 31; i++) {
      responses.push(await app.request(`/v1/disruptions/stats?${WINDOW}`))
    }
    const statuses = responses.map((r) => r.status)

    expect(statuses.filter((s) => s === 200)).toHaveLength(30)
    expect(statuses.at(-1)).toBe(429)
    const retryAfter = Number(responses.at(-1)?.headers.get('Retry-After'))
    expect(retryAfter).toBeGreaterThanOrEqual(1)
    expect(retryAfter).toBeLessThanOrEqual(60)
  })

  it('does not shadow the disruption detail route', async () => {
    const res = await createTestApp().request('/v1/disruptions/a-acute')
    expect(res.status).toBe(200)
  })
})

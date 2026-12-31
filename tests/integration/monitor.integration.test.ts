// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { OpenAPIHono } from '@hono/zod-openapi'
import { sql } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import { pino } from 'pino'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { registerDisruptionsRoutes } from '../../src/api/v1/disruptions.route.js'
import { registerMonitorRoute } from '../../src/api/v1/monitor.route.js'
import { createNoopCache } from '../../src/platform/cache/noop-cache.js'
import { DEFAULT_CACHE_TTLS } from '../../src/platform/cache/cache-ttls.js'
import { listLines } from '../../src/modules/lines/lines-repository.js'
import { createErrorHandler } from '../../src/app/error-handler.js'
import {
  DEFAULT_TRUSTED_PROXY_IPS,
  createTrustedProxies,
} from '../../src/platform/security/client-ip.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { WienerLinienMonitorRealtimeClient } from '../../src/providers/wiener-linien/monitor-realtime-client.js'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch.js'
import { loadTestConfig } from './helpers/test-config.js'
import type { Kysely } from 'kysely'
import { assignStationsToWien } from './helpers/station-regions.js'

const logger = pino({ level: 'silent' })

/**
 * Abfahrtsmonitor ("Spätere Phasen", commissioned 2026-08-17). Registers
 * the route directly on a bare OpenAPIHono (rather than the full
 * createApp()) so a fake realtime-fetch can be injected — createApp's
 * AppDeps has no fetch-injection seam (the media route's own external
 * fetches only ever happen at import time, never per-request, so no
 * precedent for one existed before this route).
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

const realtimeConfig = {
  baseUrl: 'https://realtime.example/ogd_realtime/monitor',
  connectTimeoutMs: 5_000,
  totalTimeoutMs: 15_000,
  maxBytes: 5 * 1024 * 1024,
}

function buildApp(fetchFn: typeof fetch) {
  const router = new OpenAPIHono()
  registerMonitorRoute(
    router,
    db,
    new WienerLinienMonitorRealtimeClient(realtimeConfig, fetchFn),
    createTrustedProxies(DEFAULT_TRUSTED_PROXY_IPS),
    { client: createNoopCache(), ttls: DEFAULT_CACHE_TTLS },
  )
  router.onError(createErrorHandler(logger))
  return router
}

/**
 * For the location_scope (ADR-0027) tests below — the same fixtures
 * (Teststation, RBLs 1234/1235) exercise both the monitor-scoped
 * correlation (ADR-0023, above) and the now-public, general one on
 * GET /v1/disruptions itself.
 */
function buildDisruptionsApp() {
  const router = new OpenAPIHono()
  registerDisruptionsRoutes(router, db, { client: createNoopCache(), ttls: DEFAULT_CACHE_TTLS })
  router.onError(createErrorHandler(logger))
  return router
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
  await sql`TRUNCATE TABLE monitor_platforms, monitor_station_legacy_ids, monitor_stations, external_references, disruptions, lines RESTART IDENTITY CASCADE`.execute(
    db,
  )
  await db
    .insertInto('monitor_stations')
    .values({
      id: 1,
      diva: 60200001,
      name: 'Teststation',
      municipality: 'Wien',
      lat: 48.2,
      lon: 16.3,
    })
    .execute()
  await assignStationsToWien(db)
  await db
    .insertInto('monitor_platforms')
    .values([
      {
        id: 10,
        station_id: 1,
        rbl: 1234,
        line_name: '1A',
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
        line_name: '2A',
        direction: 'H',
        sort_order: 2,
        platform_label: '2',
        lat: 48.2,
        lon: 16.3,
      },
    ])
    .execute()
})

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

/** Mirrors disruptions-repository.ts's write path closely enough for read-side tests (operator/provider, one line impact, provider_meta.relatedStops). */
async function insertDisruption(options: {
  publicId: string
  /** Omit to simulate a POI with relatedStops but no resolvable line at all (e.g. an elevator entry without relatedLines) — no disruption_impacts row gets inserted. */
  lineId?: number
  relatedStops?: number[]
  kind?: 'disruption' | 'construction' | 'elevator'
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
      provider_id: 'wiener-linien',
      operator_id: operator.id,
      category_id: -1,
      kind: options.kind ?? 'disruption',
      classifier_version: 1,
      is_news: false,
      is_stop_change: false,
      status: 'active',
      title: options.publicId,
      description: '',
      description_html: '',
      content_hash: options.publicId,
      grouping_key: options.publicId,
      provider_meta: JSON.stringify({ relatedStops: options.relatedStops ?? [] }),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  if (options.lineId !== undefined) {
    await db
      .insertInto('disruption_impacts')
      .values({
        disruption_id: disruption.id,
        line_id: options.lineId,
        precision: 'line',
        sort_order: 0,
        kind_meta: null,
      })
      .execute()
  }
}

describe('GET /v1/monitor/stations', () => {
  it('finds a station by a case-insensitive name substring', async () => {
    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/stations?q=teststat')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: Array<{ id: number; name: string }> }
    expect(body.data).toEqual([
      { id: 1, name: 'Teststation', municipality: 'Wien', lat: 48.2, lon: 16.3 },
    ])
  })

  it('returns an empty list for no match', async () => {
    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/stations?q=doesnotexist')
    const body = (await res.json()) as { data: unknown[] }
    expect(body.data).toEqual([])
  })

  it('matches tolerantly: municipality prefix, umlaut spellings, word order and ranking', async () => {
    await db
      .insertInto('monitor_stations')
      .values([
        {
          id: 51,
          diva: 51,
          name: 'Josefsplatz',
          municipality: 'Baden bei Wien',
          lat: 48.0,
          lon: 16.23,
        },
        {
          id: 52,
          diva: 52,
          name: 'Leesdorf',
          municipality: 'Baden bei Wien',
          lat: 48.0,
          lon: 16.25,
        },
        { id: 53, diva: 53, name: 'Schönbrunn', municipality: 'Wien', lat: 48.18, lon: 16.31 },
        { id: 54, diva: 54, name: 'Aßmayergasse', municipality: 'Wien', lat: 48.17, lon: 16.33 },
        { id: 55, diva: 55, name: 'Badener Straße', municipality: 'Wien', lat: 48.1, lon: 16.3 },
        {
          id: 56,
          diva: 56,
          name: 'Hauptplatz',
          municipality: 'Gerasdorf bei Wien',
          lat: 48.29,
          lon: 16.47,
        },
        { id: 57, diva: 57, name: 'Wien Mitte', municipality: 'Wien', lat: 48.2, lon: 16.38 },
        {
          id: 58,
          diva: 58,
          name: 'Bahnhof',
          municipality: 'Wiener Neudorf',
          lat: 48.08,
          lon: 16.31,
        },
      ])
      .execute()
    await assignStationsToWien(db)
    const app = buildApp(fakeFetch({}))
    const search = async (q: string) => {
      const res = await app.request(`/v1/monitor/stations?q=${encodeURIComponent(q)}`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { data: Array<{ id: number }> }
      return body.data.map((s) => s.id)
    }

    // Name hits ("Badener Straße") rank before municipality-only hits.
    expect(await search('baden')).toEqual([55, 51, 52])
    expect(await search('Baden Josefspl.')).toEqual([51])
    expect(await search('schoenbrunn')).toEqual([53])
    expect(await search('SCHONBRUNN')).toEqual([53])
    expect(await search('assmayer')).toEqual([54])
    // The municipality "Wien" alone is no hit; "Wiener Neudorf" matches by prefix, "bei Wien" is no prefix.
    expect(await search('wien')).toEqual([57, 58])
    expect(await search('wien teststation')).toEqual([1])
    expect(await search('--')).toEqual([])
  })

  it('returns a location-independent directory with unique lines and empty stations', async () => {
    await db
      .insertInto('monitor_platforms')
      .values({
        id: 12,
        station_id: 1,
        rbl: 1234,
        line_name: '1a',
        direction: '',
        sort_order: 3,
        platform_label: '1',
        wl_line_id: 1,
        pattern_id: 'directionless-copy',
        lat: 48.2,
        lon: 16.3,
      })
      .execute()
    await db
      .insertInto('monitor_stations')
      .values([
        {
          id: 3,
          diva: 3,
          name: 'Station ohne Linie',
          municipality: 'Wien',
          lat: 48.21,
          lon: 16.31,
        },
        {
          id: 4,
          diva: 4,
          name: 'Versteckte Station',
          municipality: 'Wien',
          lat: 48.22,
          lon: 16.32,
          manually_hidden: true,
        },
        {
          id: 5,
          diva: 5,
          name: 'Geloeschte Station',
          municipality: 'Wien',
          lat: 48.23,
          lon: 16.33,
          deleted: true,
        },
      ])
      .execute()
    await assignStationsToWien(db)

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/stations/directory')
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('public, max-age=300')
    const body = (await res.json()) as {
      data: Array<{ id: number; lines: string[]; lat: number; lon: number }>
    }
    expect(body.data).toEqual([
      expect.objectContaining({ id: 3, lines: [], lat: 48.21, lon: 16.31 }),
      expect.objectContaining({ id: 1, lines: ['1A', '2A'], lat: 48.2, lon: 16.3 }),
    ])
  })
})

describe('GET /v1/monitor/stations/{id}', () => {
  it('resolves an unambiguous legacy id to the canonical DIVA', async () => {
    await db.insertInto('monitor_station_legacy_ids').values({ legacy_id: 999, diva: 1 }).execute()

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/stations/999')
    expect(res.status).toBe(200)
    expect(await res.json()).toHaveProperty('data.station.id', 1)
  })

  it('collapses the reproduced Karlsplatz pattern rows by RBL and normalized line', async () => {
    await db
      .insertInto('monitor_stations')
      .values({
        id: 81,
        diva: 81,
        name: 'Karlsplatz',
        municipality: 'Wien',
        lat: 48.2003,
        lon: 16.3695,
      })
      .execute()
    await assignStationsToWien(db)
    await db
      .insertInto('monitor_platforms')
      .values([
        {
          id: 810,
          station_id: 81,
          rbl: 4109,
          line_name: 'U1',
          direction: '',
          sort_order: 1,
          platform_label: 'U1',
          wl_line_id: 1,
          pattern_id: 'u1-empty',
          lat: 48.2,
          lon: 16.37,
        },
        {
          id: 811,
          station_id: 81,
          rbl: 4109,
          line_name: 'U1',
          direction: '1',
          sort_order: 2,
          platform_label: 'U1',
          wl_line_id: 1,
          pattern_id: 'u1-direction',
          lat: 48.2,
          lon: 16.37,
        },
        {
          id: 820,
          station_id: 81,
          rbl: 4202,
          line_name: 'U2',
          direction: '',
          sort_order: 3,
          platform_label: 'U2',
          wl_line_id: 2,
          pattern_id: 'u2-empty',
          lat: 48.2,
          lon: 16.37,
        },
        {
          id: 821,
          station_id: 81,
          rbl: 4202,
          line_name: 'u2',
          direction: '2',
          sort_order: 4,
          platform_label: 'U2',
          wl_line_id: 2,
          pattern_id: 'u2-direction',
          lat: 48.2,
          lon: 16.37,
        },
        {
          id: 840,
          station_id: 81,
          rbl: 4401,
          line_name: 'U4',
          direction: '',
          sort_order: 5,
          platform_label: 'U4',
          wl_line_id: 4,
          pattern_id: 'u4-empty',
          lat: 48.2,
          lon: 16.37,
        },
        {
          id: 841,
          station_id: 81,
          rbl: 4401,
          line_name: 'U4',
          direction: '1',
          sort_order: 6,
          platform_label: 'U4',
          wl_line_id: 4,
          pattern_id: 'u4-direction',
          lat: 48.2,
          lon: 16.37,
        },
      ])
      .execute()

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/stations/81')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      data: { platforms: Array<{ id: number; rbl: number; line_name: string; direction: string }> }
    }
    expect(body.data.platforms).toEqual([
      expect.objectContaining({ id: 811, rbl: 4109, line_name: 'U1', direction: '1' }),
      expect.objectContaining({ id: 821, rbl: 4202, line_name: 'u2', direction: '2' }),
      expect.objectContaining({ id: 841, rbl: 4401, line_name: 'U4', direction: '1' }),
    ])
    expect(
      await db
        .selectFrom('monitor_platforms')
        .select(({ fn }) => fn.countAll().as('count'))
        .where('station_id', '=', 81)
        .executeTakeFirstOrThrow(),
    ).toEqual({ count: '6' })
  })

  it('fails closed for missing, hidden, orphaned and conflicting legacy mappings', async () => {
    await db
      .insertInto('monitor_station_legacy_ids')
      .values([
        { legacy_id: 4, diva: 1 },
        { legacy_id: 997, diva: 777 },
        { legacy_id: 998, diva: 1 },
        { legacy_id: 999, diva: 1 },
      ])
      .execute()
    await db
      .insertInto('monitor_stations')
      .values([
        {
          id: 998,
          diva: 998,
          name: 'Widerspruch',
          municipality: 'Wien',
          lat: 48.2,
          lon: 16.3,
        },
        {
          id: 4,
          diva: 4,
          name: 'Versteckt',
          municipality: 'Wien',
          lat: 48.2,
          lon: 16.3,
          manually_hidden: true,
        },
      ])
      .execute()
    await assignStationsToWien(db)
    await db.insertInto('monitor_station_legacy_ids').values({ legacy_id: 996, diva: 4 }).execute()

    const app = buildApp(fakeFetch({}))
    for (const id of [4, 995, 996, 997, 998]) {
      expect((await app.request('/v1/monitor/stations/' + id)).status).toBe(404)
    }
    expect((await app.request('/v1/monitor/stations/999')).status).toBe(200)
  })
})

describe('GET /v1/monitor/stations/{id}/departures', () => {
  it("batches all of a station's RBLs into one upstream request and groups departures by platform", async () => {
    await db.insertInto('monitor_station_legacy_ids').values({ legacy_id: 999, diva: 1 }).execute()

    // A second route pattern through the same physical assignment must remain
    // available to route construction without duplicating the public board.
    await db
      .insertInto('monitor_platforms')
      .values({
        id: 12,
        station_id: 1,
        rbl: 1234,
        line_name: '1A',
        direction: '',
        sort_order: 20,
        platform_label: '1',
        wl_line_id: 1,
        pattern_id: 'alternate-pattern',
        lat: 48.2,
        lon: 16.3,
      })
      .execute()

    const fetchFn = fakeFetch({
      'https://realtime.example/ogd_realtime/monitor?stopId=1234&stopId=1235': jsonResponse({
        data: {
          monitors: [
            {
              locationStop: { properties: { attributes: { rbl: 1234 } } },
              lines: [
                {
                  name: '1A',
                  towards: 'Praterstern',
                  barrierFree: true,
                  departures: {
                    departure: [
                      {
                        departureTime: { timePlanned: 't1', timeReal: 't1r', countdown: 3 },
                        vehicle: { cooling: true },
                      },
                      {
                        departureTime: { timePlanned: 't1', timeReal: 't1r', countdown: 3 },
                        vehicle: { cooling: false },
                      },
                    ],
                  },
                },
              ],
            },
            {
              locationStop: { properties: { attributes: { rbl: 1235 } } },
              lines: [
                {
                  name: '2A',
                  towards: 'Hauptbahnhof',
                  barrierFree: false,
                  departures: {
                    departure: [{ departureTime: { timePlanned: 't2', countdown: 7 } }],
                  },
                },
              ],
            },
          ],
          message: { value: 'OK', messageCode: 1, serverTime: 'now' },
        },
      }),
    })

    const app = buildApp(fetchFn)
    const res = await app.request('/v1/monitor/stations/999/departures')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      data: {
        station: { id: number; name: string }
        platforms: Array<{ rbl: number; line_name: string; departures: unknown[] }>
      }
    }
    expect(body.data.station).toEqual({ id: 1, name: 'Teststation', municipality: 'Wien' })
    expect(body.data.platforms).toHaveLength(2)
    expect(body.data.platforms[0]).toMatchObject({
      rbl: 1234,
      line_name: '1A',
      direction: 'H',
      departures: [
        {
          towards: 'Praterstern',
          barrier_free: true,
          air_conditioned: true,
          countdown: 3,
          time_real: 't1r',
        },
        {
          towards: 'Praterstern',
          barrier_free: true,
          air_conditioned: false,
          countdown: 3,
          time_real: 't1r',
        },
      ],
    })
    expect(body.data.platforms[1]).toMatchObject({
      rbl: 1235,
      line_name: '2A',
      departures: [
        {
          towards: 'Hauptbahnhof',
          barrier_free: false,
          air_conditioned: null,
          countdown: 7,
          time_real: null,
        },
      ],
    })
  })

  it('does not duplicate or mislabel lines that share one physical RBL', async () => {
    await db
      .insertInto('monitor_stations')
      .values({
        id: 2,
        diva: 2,
        name: 'Teststation',
        municipality: 'Wien',
        lat: 48.2,
        lon: 16.3,
      })
      .execute()
    await assignStationsToWien(db)
    await db
      .insertInto('monitor_platforms')
      .values([
        {
          id: 21,
          station_id: 2,
          rbl: 555,
          line_name: '5',
          direction: 'H',
          sort_order: 1,
          platform_label: null,
          wl_line_id: 5,
          lat: 48.2,
          lon: 16.3,
        },
        {
          id: 22,
          station_id: 2,
          rbl: 555,
          line_name: '5B',
          direction: 'H',
          sort_order: 1,
          platform_label: null,
          wl_line_id: 50,
          lat: 48.2,
          lon: 16.3,
        },
      ])
      .execute()

    let requestedUrl = ''
    const app = buildApp(async (input) => {
      requestedUrl = String(input)
      return jsonResponse({
        data: {
          monitors: [
            {
              locationStop: { properties: { attributes: { rbl: 555 } } },
              lines: [
                {
                  name: '5',
                  towards: 'Westbahnhof',
                  barrierFree: true,
                  departures: {
                    departure: [{ departureTime: { timePlanned: 'five', countdown: 2 } }],
                  },
                },
                {
                  name: '5B',
                  towards: 'Westbahnhof',
                  barrierFree: true,
                  departures: {
                    departure: [{ departureTime: { timePlanned: 'five-b', countdown: 4 } }],
                  },
                },
              ],
            },
          ],
        },
      })()
    })

    const res = await app.request('/v1/monitor/stations/2/departures')
    const body = (await res.json()) as {
      data: { platforms: Array<{ line_name: string; departures: Array<{ time_planned: string }> }> }
    }
    expect(new URL(requestedUrl).searchParams.getAll('stopId')).toEqual(['555'])
    expect(
      body.data.platforms.map((platform) => ({
        lineName: platform.line_name,
        planned: platform.departures.map((departure) => departure.time_planned),
      })),
    ).toEqual([
      { lineName: '5', planned: ['five'] },
      { lineName: '5B', planned: ['five-b'] },
    ])
  })

  it('404s for an unknown station', async () => {
    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/stations/999/departures')
    expect(res.status).toBe(404)
  })

  it('404s when the upstream Wiener Linien API is unreachable', async () => {
    const fetchFn = fakeFetch({
      'https://realtime.example/ogd_realtime/monitor?stopId=1234&stopId=1235': () =>
        new Response('', { status: 503 }),
    })
    const app = buildApp(fetchFn)
    const res = await app.request('/v1/monitor/stations/1/departures')
    expect(res.status).toBe(404)
  })
})

describe('GET /v1/monitor/stations/{id}/disruptions', () => {
  it('shows a line-wide disruption (no relatedStops) for every station on that line', async () => {
    const lineId = await insertLine('1A')
    await insertDisruption({ publicId: 'linewide-1', lineId })

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/stations/1/disruptions')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: Array<{ id: string }> }
    expect(body.data.map((d) => d.id)).toEqual(['linewide-1'])
  })

  it('excludes an elevator outage with no relatedStops from a station it never named, even though it shares a line (reported: Karlsplatz elevator shown at Donauinsel)', async () => {
    const lineId = await insertLine('1A')
    // Real live example: "u1-u2-u4-karlsplatz" has kind_meta.station ===
    // "Karlsplatz" but an empty provider_meta.relatedStops — unlike a
    // genuinely line-wide construction notice, an elevator outage always
    // concerns one specific physical location, so treating the missing
    // relatedStops as "applies everywhere on the line" was wrong.
    await insertDisruption({ publicId: 'elevator-elsewhere', lineId, kind: 'elevator' })

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/stations/1/disruptions')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: unknown[] }
    expect(body.data).toEqual([])
  })

  it("still includes an elevator outage that does name this station's own RBL", async () => {
    const lineId = await insertLine('1A')
    await insertDisruption({
      publicId: 'elevator-here',
      lineId,
      relatedStops: [1234],
      kind: 'elevator',
    })

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/stations/1/disruptions')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: Array<{ id: string }> }
    expect(body.data.map((d) => d.id)).toEqual(['elevator-here'])
  })

  it("excludes a disruption naming only a different station's RBL, even on a shared line", async () => {
    const lineId = await insertLine('1A')
    // Teststation's own platform on 1A is RBL 1234 — 9999 belongs to
    // some other, unrelated station on the same line (the Stephansplatz/
    // Praterstern case from the bug report).
    await insertDisruption({ publicId: 'other-stop', lineId, relatedStops: [9999] })

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/stations/1/disruptions')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: unknown[] }
    expect(body.data).toEqual([])
  })

  it("includes a disruption naming this station's own RBL through a legacy id", async () => {
    const lineId = await insertLine('1A')
    await insertDisruption({ publicId: 'this-stop', lineId, relatedStops: [1234] })
    await db.insertInto('monitor_station_legacy_ids').values({ legacy_id: 999, diva: 1 }).execute()

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/stations/999/disruptions')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: Array<{ id: string }> }
    expect(body.data.map((d) => d.id)).toEqual(['this-stop'])
  })

  it('resolves location_scope/affected_stations for an item matched by its own RBL, instead of defaulting to "line"', async () => {
    const lineId = await insertLine('1A')
    await insertDisruption({ publicId: 'this-stop-scoped', lineId, relatedStops: [1234] })

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/stations/1/disruptions')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      data: Array<{
        id: string
        location_scope: string
        affected_stations: Array<{ station_id: number }>
      }>
    }
    const d = body.data.find((item) => item.id === 'this-stop-scoped')
    // Before the fix this endpoint never resolved location at all — every
    // item, even one this route selected specifically because it named
    // THIS station's own RBL, always reported the shared schema's "line"/
    // [] default, misrepresenting a stop-specific alert as line-wide.
    expect(d?.location_scope).toBe('stations')
    expect(d?.affected_stations).toHaveLength(1)
    expect(d?.affected_stations[0]?.station_id).toBe(1)
  })

  it('includes an exact RBL match even with no line association at all', async () => {
    // A real, supported input from mapNewsFeed: an elevator POI can carry
    // relatedStops without any relatedLines (see mapping.test.ts's
    // "carries an elevator poi's relatedStops into providerMeta too") — no
    // resolvable line means no disruption_impacts row at all. The old,
    // unconditional line-match prefilter rejected this before the exact
    // RBL match could ever apply. The station still needs its own line
    // ('1A') to exist so the route's line-resolution step doesn't
    // short-circuit to an empty result before ever reaching the RBL filter.
    await insertLine('1A')
    await insertDisruption({ publicId: 'no-line-but-matches', relatedStops: [1234] })

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/stations/1/disruptions')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: Array<{ id: string }> }
    expect(body.data.map((d) => d.id)).toEqual(['no-line-but-matches'])
  })

  it("includes an exact RBL match even when none of the station's own lines resolve", async () => {
    // No insertLine('1A') here on purpose: the station's own platform line
    // name has no corresponding static `lines` row at all (e.g. the static
    // import hasn't caught up yet). The old early-return guard treated an
    // empty lineIds as "nothing to check" and returned {data: []} before
    // the RBL filter ever ran, hiding an exact RBL match even though the
    // SQL filter itself already handles an empty lineIds correctly.
    await insertDisruption({ publicId: 'station-lines-unresolved', relatedStops: [1234] })

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/stations/1/disruptions')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: Array<{ id: string }> }
    expect(body.data.map((d) => d.id)).toEqual(['station-lines-unresolved'])
  })

  it('excludes a disruption on a line this station does not serve', async () => {
    const otherLineId = await insertLine('3A')
    await insertDisruption({ publicId: 'unrelated-line', lineId: otherLineId })

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/stations/1/disruptions')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: unknown[] }
    expect(body.data).toEqual([])
  })

  it('404s for an unknown station', async () => {
    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/stations/999/disruptions')
    expect(res.status).toBe(404)
  })

  it('returns more than one internal page worth of results, not silently truncated at MAX_PER_PAGE', async () => {
    const lineId = await insertLine('1A')
    const count = 105 // > dto.ts's MAX_PER_PAGE (100)
    for (let i = 0; i < count; i++) {
      await insertDisruption({ publicId: `bulk-${i}`, lineId })
    }

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/stations/1/disruptions')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: unknown[] }
    expect(body.data).toHaveLength(count)
    // 105 sequential inserts dominate the runtime against a remote test
    // database; the request itself stays well below a second.
  }, 30_000)
})

describe('GET /v1/disruptions — location_scope (ADR-0027)', () => {
  it('is "line" for a disruption with no relatedStops', async () => {
    const lineId = await insertLine('1A')
    await insertDisruption({ publicId: 'linewide', lineId })

    const app = buildDisruptionsApp()
    const res = await app.request('/v1/disruptions?status=active')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      data: Array<{ id: string; location_scope: string; affected_stations: unknown[] }>
    }
    const d = body.data.find((x) => x.id === 'linewide')
    expect(d).toMatchObject({ location_scope: 'line', affected_stations: [] })
  })

  it('is "stations" and resolves the real station name/id when a relatedStops RBL matches a current platform', async () => {
    const lineId = await insertLine('1A')
    await insertDisruption({ publicId: 'at-teststation', lineId, relatedStops: [1234] })

    const app = buildDisruptionsApp()
    const res = await app.request('/v1/disruptions?status=active')
    const body = (await res.json()) as {
      data: Array<{
        id: string
        location_scope: string
        affected_stations: Array<{ station_id: number; name: string; directions: string[] }>
      }>
    }
    const d = body.data.find((x) => x.id === 'at-teststation')
    expect(d?.location_scope).toBe('stations')
    expect(d?.affected_stations).toEqual([
      { station_id: 1, name: 'Teststation', directions: ['H'] },
    ])
  })

  it('unions multiple resolved platforms of the same station into one entry, not two', async () => {
    const lineId = await insertLine('1A')
    // RBL 1234 and 1235 both belong to station 1 (Teststation), both
    // direction 'H' in this fixture — must collapse to one affected
    // station, not appear twice.
    await insertDisruption({ publicId: 'both-platforms', lineId, relatedStops: [1234, 1235] })

    const app = buildDisruptionsApp()
    const res = await app.request('/v1/disruptions?status=active')
    const body = (await res.json()) as {
      data: Array<{ id: string; affected_stations: Array<{ station_id: number }> }>
    }
    const d = body.data.find((x) => x.id === 'both-platforms')
    expect(d?.affected_stations).toHaveLength(1)
  })

  it('is "unresolved" when relatedStops are named but none map to a current monitor_platforms row', async () => {
    const lineId = await insertLine('1A')
    await insertDisruption({ publicId: 'retired-rbl', lineId, relatedStops: [999999] })

    const app = buildDisruptionsApp()
    const res = await app.request('/v1/disruptions?status=active')
    const body = (await res.json()) as {
      data: Array<{ id: string; location_scope: string; affected_stations: unknown[] }>
    }
    const d = body.data.find((x) => x.id === 'retired-rbl')
    expect(d).toMatchObject({ location_scope: 'unresolved', affected_stations: [] })
  })

  it('never leaks raw RBLs or provider_meta into the public response', async () => {
    const lineId = await insertLine('1A')
    await insertDisruption({ publicId: 'no-leak', lineId, relatedStops: [1234] })

    const app = buildDisruptionsApp()
    const res = await app.request('/v1/disruptions?status=active')
    const text = await res.text()
    expect(text).not.toContain('relatedStops')
    expect(text).not.toContain('provider_meta')
    expect(text).not.toContain('1234')
  })

  it('resolves location_scope on GET /v1/disruptions/{id} too', async () => {
    const lineId = await insertLine('1A')
    await insertDisruption({ publicId: 'detail-scope', lineId, relatedStops: [1234] })

    const app = buildDisruptionsApp()
    const res = await app.request('/v1/disruptions/detail-scope')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      data: { location_scope: string; affected_stations: Array<{ station_id: number }> }
    }
    expect(body.data.location_scope).toBe('stations')
    expect(body.data.affected_stations).toEqual([
      { station_id: 1, name: 'Teststation', directions: ['H'] },
    ])
  })
})

interface RoutePlatformFixture {
  id: number
  stationId: number
  rbl: number
  lineName: string
  direction: string
  sortOrder: number
  wlLineId: number | null
  platformLabel?: string | null
  patternId?: string | null
}

async function insertRouteStation(input: {
  id: number
  name: string
  municipality?: string
}): Promise<void> {
  await db
    .insertInto('monitor_stations')
    .values({
      id: input.id,
      diva: 60200000 + input.id,
      name: input.name,
      municipality: input.municipality ?? 'Wien',
      lat: 48.2,
      lon: 16.3,
    })
    .execute()
  await assignStationsToWien(db)
}

async function insertRoutePlatforms(platforms: RoutePlatformFixture[]): Promise<void> {
  await db
    .insertInto('monitor_platforms')
    .values(
      platforms.map((p) => ({
        id: p.id,
        station_id: p.stationId,
        rbl: p.rbl,
        line_name: p.lineName,
        direction: p.direction,
        sort_order: p.sortOrder,
        platform_label: p.platformLabel ?? null,
        wl_line_id: p.wlLineId,
        pattern_id: p.patternId ?? null,
        lat: 48.2,
        lon: 16.3,
      })),
    )
    .execute()
}

describe('GET /v1/monitor/lines/{line}/route', () => {
  it('agrees with has_route of the lines list: only a visible platform makes a route', async () => {
    await insertLine('U4')
    await insertLine('S80')
    await insertRouteStation({ id: 100, name: 'A' })
    await insertRoutePlatforms([
      {
        id: 200,
        stationId: 100,
        rbl: 5001,
        lineName: 'U4',
        direction: 'H',
        sortOrder: 1,
        wlLineId: 900,
      },
      {
        id: 201,
        stationId: 100,
        rbl: 5002,
        lineName: 'S80',
        direction: 'H',
        sortOrder: 1,
        wlLineId: 901,
      },
    ])
    // Soft-deleted in the source: still listed as a line, but without a route.
    await db.updateTable('monitor_platforms').set({ deleted: true }).where('id', '=', 201).execute()

    const lines = await listLines(db)
    expect(lines.map((line) => [line.name, line.hasRoute])).toEqual([
      ['S80', false],
      ['U4', true],
    ])

    const app = buildApp(fakeFetch({}))
    expect((await app.request('/v1/monitor/lines/u4/route')).status).toBe(200)
    expect((await app.request('/v1/monitor/lines/s80/route')).status).toBe(404)
  })

  it('returns a simple line in both directions, ordered by sort_order (U4-like)', async () => {
    await insertRouteStation({ id: 100, name: 'Hütteldorf' })
    await insertRouteStation({ id: 101, name: 'Ober St. Veit' })
    await insertRouteStation({ id: 102, name: 'Heiligenstadt' })
    await insertRoutePlatforms([
      {
        id: 200,
        stationId: 100,
        rbl: 5001,
        lineName: 'U4',
        direction: 'H',
        sortOrder: 1,
        wlLineId: 900,
      },
      {
        id: 201,
        stationId: 101,
        rbl: 5002,
        lineName: 'U4',
        direction: 'H',
        sortOrder: 2,
        wlLineId: 900,
      },
      {
        id: 202,
        stationId: 102,
        rbl: 5003,
        lineName: 'U4',
        direction: 'H',
        sortOrder: 5,
        wlLineId: 900,
      },
      {
        id: 203,
        stationId: 102,
        rbl: 5004,
        lineName: 'U4',
        direction: 'R',
        sortOrder: 1,
        wlLineId: 900,
      },
      {
        id: 204,
        stationId: 100,
        rbl: 5005,
        lineName: 'U4',
        direction: 'R',
        sortOrder: 5,
        wlLineId: 900,
      },
    ])

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/lines/u4/route')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      data: {
        line: { name: string }
        directions: Array<{
          code: string
          from: string | null
          to: string | null
          variants: Array<{ ambiguous: boolean; stops: Array<{ name: string; order: number }> }>
        }>
      }
    }
    expect(body.data.line.name).toBe('U4')
    expect(body.data.directions).toHaveLength(2)

    const h = body.data.directions.find((d) => d.code === 'H')!
    expect(h.from).toBe('Hütteldorf')
    expect(h.to).toBe('Heiligenstadt')
    expect(h.variants[0]!.stops.map((s) => ({ name: s.name, order: s.order }))).toEqual([
      { name: 'Hütteldorf', order: 1 },
      { name: 'Ober St. Veit', order: 2 },
      { name: 'Heiligenstadt', order: 3 },
    ])
  })

  it('merges multiple platforms of the same station into one stop, not duplicate rows', async () => {
    await insertRouteStation({ id: 100, name: 'Hütteldorf' })
    await insertRouteStation({ id: 101, name: 'Ober St. Veit' })
    await insertRoutePlatforms([
      {
        id: 200,
        stationId: 100,
        rbl: 5001,
        lineName: 'U4',
        direction: 'H',
        sortOrder: 1,
        wlLineId: 900,
        platformLabel: '1',
      },
      {
        id: 201,
        stationId: 100,
        rbl: 5002,
        lineName: 'U4',
        direction: 'H',
        sortOrder: 1,
        wlLineId: 900,
        platformLabel: '2',
      },
      {
        id: 202,
        stationId: 101,
        rbl: 5003,
        lineName: 'U4',
        direction: 'H',
        sortOrder: 2,
        wlLineId: 900,
      },
    ])

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/lines/U4/route')
    const body = (await res.json()) as {
      data: {
        directions: Array<{
          variants: Array<{
            stops: Array<{ name: string; rbls: number[]; platform_labels: string[] }>
          }>
        }>
      }
    }
    const stops = body.data.directions[0]!.variants[0]!.stops
    expect(stops).toHaveLength(2)
    expect(stops[0]).toMatchObject({
      name: 'Hütteldorf',
      rbls: [5001, 5002],
      platform_labels: ['1', '2'],
    })
  })

  it('excludes the current line but includes other lines at the same station as transfers', async () => {
    await insertRouteStation({ id: 100, name: 'Karlsplatz' })
    await insertRoutePlatforms([
      {
        id: 200,
        stationId: 100,
        rbl: 5001,
        lineName: 'U4',
        direction: 'H',
        sortOrder: 1,
        wlLineId: 900,
      },
      {
        id: 201,
        stationId: 100,
        rbl: 5002,
        lineName: 'U1',
        direction: 'H',
        sortOrder: 1,
        wlLineId: 901,
      },
      {
        id: 202,
        stationId: 100,
        rbl: 5003,
        lineName: 'U2',
        direction: 'H',
        sortOrder: 1,
        wlLineId: 902,
      },
    ])

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/lines/u4/route')
    const body = (await res.json()) as {
      data: { directions: Array<{ variants: Array<{ stops: Array<{ transfers: string[] }> }> }> }
    }
    expect(body.data.directions[0]!.variants[0]!.stops[0]!.transfers).toEqual(['U1', 'U2'])
  })

  it('excludes a deleted station and a deleted platform', async () => {
    await insertRouteStation({ id: 100, name: 'Hütteldorf' })
    await insertRouteStation({ id: 101, name: 'Deleted station' })
    await insertRoutePlatforms([
      {
        id: 200,
        stationId: 100,
        rbl: 5001,
        lineName: 'U4',
        direction: 'H',
        sortOrder: 1,
        wlLineId: 900,
      },
      {
        id: 201,
        stationId: 101,
        rbl: 5002,
        lineName: 'U4',
        direction: 'H',
        sortOrder: 2,
        wlLineId: 900,
      },
      {
        id: 202,
        stationId: 100,
        rbl: 5003,
        lineName: 'U4',
        direction: 'H',
        sortOrder: 3,
        wlLineId: 900,
      },
    ])
    await db.updateTable('monitor_stations').set({ deleted: true }).where('id', '=', 101).execute()
    await db.updateTable('monitor_platforms').set({ deleted: true }).where('id', '=', 202).execute()

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/lines/u4/route')
    const body = (await res.json()) as {
      data: { directions: Array<{ variants: Array<{ stops: Array<{ name: string }> }> }> }
    }
    expect(body.data.directions[0]!.variants[0]!.stops.map((s) => s.name)).toEqual(['Hütteldorf'])
  })

  it('excludes a manually hidden station even while the source row remains active', async () => {
    await insertRouteStation({ id: 100, name: 'Schottentor' })
    await insertRouteStation({ id: 101, name: 'Parlament' })
    await insertRoutePlatforms([
      {
        id: 200,
        stationId: 100,
        rbl: 5001,
        lineName: 'D',
        direction: 'H',
        sortOrder: 1,
        wlLineId: 900,
      },
      {
        id: 201,
        stationId: 101,
        rbl: 5002,
        lineName: 'D',
        direction: 'H',
        sortOrder: 2,
        wlLineId: 900,
      },
    ])
    await db
      .updateTable('monitor_stations')
      .set({ manually_hidden: true })
      .where('id', '=', 101)
      .execute()

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/lines/D/route')
    const body = (await res.json()) as {
      data: { directions: Array<{ variants: Array<{ stops: Array<{ name: string }> }> }> }
    }
    expect(body.data.directions[0]!.variants[0]!.stops.map((stop) => stop.name)).toEqual([
      'Schottentor',
    ])
  })

  it('groups two real route variants sharing one line name by wl_line_id (41A/Rufbus-like)', async () => {
    await insertRouteStation({ id: 100, name: 'A' })
    await insertRouteStation({ id: 101, name: 'B' })
    await insertRouteStation({ id: 102, name: 'C' })
    await insertRoutePlatforms([
      {
        id: 200,
        stationId: 100,
        rbl: 5001,
        lineName: '41A',
        direction: 'H',
        sortOrder: 1,
        wlLineId: 900,
      },
      {
        id: 201,
        stationId: 101,
        rbl: 5002,
        lineName: '41A',
        direction: 'H',
        sortOrder: 2,
        wlLineId: 900,
      },
      {
        id: 202,
        stationId: 100,
        rbl: 5003,
        lineName: '41A',
        direction: 'H',
        sortOrder: 1,
        wlLineId: 901,
      },
      {
        id: 203,
        stationId: 102,
        rbl: 5004,
        lineName: '41A',
        direction: 'H',
        sortOrder: 2,
        wlLineId: 901,
      },
    ])

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/lines/41A/route')
    const body = (await res.json()) as {
      data: {
        directions: Array<{ variants: Array<{ id: string; stops: Array<{ name: string }> }> }>
      }
    }
    const variants = body.data.directions[0]!.variants
    expect(variants).toHaveLength(2)
    expect(variants.find((v) => v.id === '900')!.stops.map((s) => s.name)).toEqual(['A', 'B'])
    expect(variants.find((v) => v.id === '901')!.stops.map((s) => s.name)).toEqual(['A', 'C'])
  })

  it('flags ambiguous instead of guessing when two different stations collide on the same sort_order', async () => {
    await insertRouteStation({ id: 100, name: 'A' })
    await insertRouteStation({ id: 101, name: 'B' })
    await insertRoutePlatforms([
      {
        id: 200,
        stationId: 100,
        rbl: 5001,
        lineName: 'X1',
        direction: 'H',
        sortOrder: 1,
        wlLineId: 900,
      },
      {
        id: 201,
        stationId: 101,
        rbl: 5002,
        lineName: 'X1',
        direction: 'H',
        sortOrder: 1,
        wlLineId: 900,
      },
    ])

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/lines/X1/route')
    const body = (await res.json()) as {
      data: { directions: Array<{ variants: Array<{ ambiguous: boolean; stops: unknown[] }> }> }
    }
    expect(body.data.directions[0]!.variants[0]).toMatchObject({ ambiguous: true, stops: [] })
  })

  it('resolves mode/color from existing line metadata when a lines row exists', async () => {
    await insertRouteStation({ id: 100, name: 'A' })
    await insertRoutePlatforms([
      {
        id: 200,
        stationId: 100,
        rbl: 5001,
        lineName: 'U4',
        direction: 'H',
        sortOrder: 1,
        wlLineId: 900,
      },
    ])
    // U-Bahn mode's wl_name_pattern (`^U[1-9][0-9]*$`) already classifies "U4"
    // without needing an explicit lines row — resolveLineModeAndColor falls
    // back to classifyLineMode when no `lines` row exists yet.
    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/lines/u4/route')
    const body = (await res.json()) as {
      data: { line: { mode: string | null; color: string | null } }
    }
    expect(body.data.line.mode).toBe('u_bahn')
    expect(body.data.line.color).toBe('#ff0000')
  })

  it('is case-insensitive and URL-decodes the line param', async () => {
    await insertRouteStation({ id: 100, name: 'A' })
    await insertRoutePlatforms([
      {
        id: 200,
        stationId: 100,
        rbl: 5001,
        lineName: 'N25',
        direction: 'H',
        sortOrder: 1,
        wlLineId: 900,
      },
    ])

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/lines/n25/route')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: { line: { name: string } } }
    expect(body.data.line.name).toBe('N25')
  })

  it('404s for an unknown line', async () => {
    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/lines/does-not-exist/route')
    expect(res.status).toBe(404)
  })
  it('returns directed variants with primary/relation metadata and directionless patterns separately (ADR-0038)', async () => {
    await insertRouteStation({ id: 100, name: 'Ottakring' })
    await insertRouteStation({ id: 101, name: 'Volkstheater' })
    await insertRouteStation({ id: 102, name: 'Simmering' })
    let id = 300
    const pattern = (patternId: string, direction: string, stations: number[]) =>
      stations.map((stationId, index) => ({
        id: id++,
        stationId,
        rbl: 6000 + id,
        lineName: 'U3',
        direction,
        sortOrder: index,
        wlLineId: 303,
        patternId,
      }))
    await insertRoutePlatforms([
      ...pattern('1', '1', [100, 101, 102]),
      ...pattern('2', '2', [102, 101, 100]),
      ...pattern('5', '1', [100, 101, 102]), // exact duplicate of 1
      ...pattern('7', '1', [100, 101]), // short working
      ...pattern('3', '', [100]), // directionless one-stop pattern
    ])

    const app = buildApp(fakeFetch({}))
    const res = await app.request('/v1/monitor/lines/u3/route')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      data: {
        directions: Array<{
          code: string
          directed: boolean
          primary_basis: string | null
          label: string | null
          variants: Array<{
            id: string
            is_primary: boolean
            relation: string
            label: string | null
            from: string | null
            to: string | null
            source_pattern_ids: string[]
          }>
        }>
        unassigned_variants: Array<{
          relation: string
          is_primary: boolean
          source_pattern_ids: string[]
        }>
      }
    }
    expect(body.data.directions.map((d) => [d.code, d.directed, d.primary_basis, d.label])).toEqual(
      [
        ['1', true, 'lowest_pattern_id_mirrored', 'Ottakring → Simmering'],
        ['2', true, 'lowest_pattern_id_mirrored', 'Simmering → Ottakring'],
      ],
    )
    expect(body.data.directions[0]!.variants).toEqual([
      expect.objectContaining({
        id: '303:1',
        is_primary: true,
        relation: 'primary',
        from: 'Ottakring',
        to: 'Simmering',
        source_pattern_ids: ['1', '5'],
      }),
      expect.objectContaining({
        id: '303:7',
        is_primary: false,
        relation: 'short',
        label: 'Ottakring → Volkstheater',
      }),
    ])
    expect(body.data.unassigned_variants).toEqual([
      expect.objectContaining({ relation: 'other', is_primary: false, source_pattern_ids: ['3'] }),
    ])
  })
})

describe('stations of other regions (ADR-0057, Task 4d)', () => {
  beforeEach(async () => {
    // A station of the MVO register in Styria, named like the Vienna one so
    // every search would find it if the region filter were missing.
    await db
      .insertInto('monitor_stations')
      .values({
        id: 64603040,
        diva: 64603040,
        name: 'Teststation Graz',
        municipality: 'Graz',
        lat: 47.067,
        lon: 15.442,
        source: 'mvo',
        dhid: 'at:46:3040',
      })
      .execute()
    await db
      .insertInto('station_regions')
      .values({ station_id: 64603040, region: 'steiermark' })
      .execute()
  })

  it('leaves search, directory and detail unchanged', async () => {
    const app = buildApp(fakeFetch({}))

    const search = await app.request('/v1/monitor/stations?q=teststation')
    const searchBody = (await search.json()) as { data: Array<{ id: number }> }
    expect(searchBody.data.map((s) => s.id)).toEqual([1])

    const directory = await app.request('/v1/monitor/stations/directory')
    const directoryBody = (await directory.json()) as { data: Array<{ id: number }> }
    expect(directoryBody.data.map((s) => s.id)).toEqual([1])

    const detail = await app.request('/v1/monitor/stations/64603040')
    expect(detail.status).toBe(404)
  })
})

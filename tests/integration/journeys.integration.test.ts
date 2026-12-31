// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { OpenAPIHono } from '@hono/zod-openapi'
import { sql } from 'kysely'
import type { Kysely } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import { pino } from 'pino'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { registerJourneysRoute } from '../../src/api/v1/journeys.route.js'
import { createErrorHandler } from '../../src/app/error-handler.js'
import { DEFAULT_CACHE_TTLS } from '../../src/platform/cache/cache-ttls.js'
import { createNoopCache } from '../../src/platform/cache/noop-cache.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { createTrustedProxies } from '../../src/platform/security/client-ip.js'
import { WienerLinienRoutingClient } from '../../src/providers/wiener-linien/routing-client.js'
import { loadTestConfig } from './helpers/test-config.js'
import { assignStationsToWien } from './helpers/station-regions.js'

/**
 * GET /v1/journeys (ADR-0056) end to end against PostgreSQL: our station ids
 * become WL-DIVAs in the upstream request, and the stops of the answer
 * become our station ids again. Upstream is a fake fetch serving a captured
 * response.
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
const fixture = readFileSync(
  path.join(
    __dirname,
    '..',
    '..',
    'src',
    'providers',
    'wiener-linien',
    'fixtures',
    'wl_routing_trip_direct.json',
  ),
  'utf-8',
)

const config = loadTestConfig()
let db: Kysely<DB>
let requested: URL[] = []

const upstream = (async (input: Parameters<typeof fetch>[0]) => {
  requested.push(new URL(input instanceof URL ? input.toString() : String(input)))
  return new Response(fixture, { status: 200, headers: { 'content-type': 'application/json' } })
}) as typeof fetch

function buildApp() {
  const router = new OpenAPIHono()
  registerJourneysRoute(
    router,
    db,
    new WienerLinienRoutingClient(
      {
        baseUrl: 'https://routing.example/ogd_routing/XML_TRIP_REQUEST2',
        connectTimeoutMs: 5_000,
        totalTimeoutMs: 15_000,
        maxBytes: 5 * 1024 * 1024,
      },
      upstream,
    ),
    createTrustedProxies([]),
    { client: createNoopCache(), ttls: DEFAULT_CACHE_TTLS },
  )
  router.onError(createErrorHandler(pino({ level: 'silent' })))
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
  requested = []
  // external_references too: other test files share this database, and their
  // references (entity_id 1, 2, …, last seen weeks ago) would otherwise
  // attach to the disruptions below and mark them as ended.
  await sql`TRUNCATE TABLE monitor_platforms, monitor_station_legacy_ids, monitor_stations, disruptions, external_references, lines RESTART IDENTITY CASCADE`.execute(
    db,
  )
  await db
    .insertInto('monitor_stations')
    .values([
      {
        id: 1198,
        diva: 60201198,
        name: 'Schwedenplatz',
        municipality: 'Wien',
        lat: 48.21,
        lon: 16.37,
      },
      {
        id: 1095,
        diva: 60201095,
        name: 'Reumannplatz',
        municipality: 'Wien',
        lat: 48.17,
        lon: 16.37,
      },
      // Keplerplatz, an intermediate stop of the U1 in the fixture, is hidden.
      {
        id: 1093,
        diva: 60201093,
        name: 'Keplerplatz',
        municipality: 'Wien',
        lat: 48.18,
        lon: 16.37,
        manually_hidden: true,
      },
    ])
    .execute()
  await assignStationsToWien(db)
  await db.insertInto('monitor_station_legacy_ids').values({ legacy_id: 77, diva: 1198 }).execute()
  // listLines only knows lines that have a platform in the monitor directory.
  await db
    .insertInto('monitor_platforms')
    .values([
      {
        id: 10,
        station_id: 1198,
        rbl: 4101,
        line_name: 'U1',
        direction: 'H',
        sort_order: 1,
        platform_label: '2',
        lat: 48.21,
        lon: 16.37,
      },
      {
        id: 11,
        station_id: 1095,
        rbl: 4102,
        line_name: 'U1',
        direction: 'R',
        sort_order: 1,
        platform_label: '1',
        lat: 48.17,
        lon: 16.37,
      },
    ])
    .execute()
})

async function insertU1Disruption(publicId: string, relatedStops: number[] = []): Promise<void> {
  const operator = await db
    .selectFrom('operators')
    .select('id')
    .where('slug', '=', 'wiener-linien')
    .executeTakeFirstOrThrow()
  const line =
    (await db.selectFrom('lines').select('id').where('name', '=', 'U1').executeTakeFirst()) ??
    (await db
      .insertInto('lines')
      .values({ operator_id: operator.id, name: 'U1', mode_id: null, color: null })
      .returning('id')
      .executeTakeFirstOrThrow())
  const disruption = await db
    .insertInto('disruptions')
    .values({
      public_id: publicId,
      provider_id: 'wiener-linien',
      operator_id: operator.id,
      category_id: -1,
      kind: 'disruption',
      classifier_version: 1,
      is_news: false,
      is_stop_change: false,
      status: 'active',
      title: publicId,
      description: '',
      description_html: '',
      content_hash: publicId,
      grouping_key: publicId,
      provider_meta: JSON.stringify({ relatedStops }),
    })
    .returning('id')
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

describe('GET /v1/journeys (integration)', () => {
  it('sends DIVAs upstream and maps stops back to station ids', async () => {
    const res = await buildApp().request(
      '/v1/journeys?from_station=1198&to_station=1095&time=2026-12-21T08:55:00%2B01:00',
    )
    expect(res.status).toBe(200)
    expect(requested).toHaveLength(1)
    expect(requested[0]!.searchParams.get('name_origin')).toBe('60201198')
    expect(requested[0]!.searchParams.get('name_destination')).toBe('60201095')
    expect(requested[0]!.searchParams.get('itdTime')).toBe('0855')

    const body = (await res.json()) as {
      data: {
        from: { id: number; name: string }
        journeys: Array<{
          legs: Array<{
            from: { station_id: number | null }
            to: { station_id: number | null }
            intermediate_stops: Array<{ place: { name: string; station_id: number | null } }>
          }>
        }>
      }
    }
    expect(body.data.from).toMatchObject({ id: 1198, name: 'Schwedenplatz' })
    const leg = body.data.journeys[0]!.legs[0]!
    expect(leg.from.station_id).toBe(1198)
    expect(leg.to.station_id).toBe(1095)
    const keplerplatz = leg.intermediate_stops.find((s) => s.place.name.includes('Keplerplatz'))
    expect(keplerplatz?.place.station_id).toBeNull()
  })

  it('sends a rounded coordinate upstream and returns the station position', async () => {
    const res = await buildApp().request(
      '/v1/journeys?from_lat=48.208312&from_lon=16.372549&to_station=1095',
    )
    expect(res.status).toBe(200)
    expect(requested[0]!.searchParams.get('type_origin')).toBe('coord')
    expect(requested[0]!.searchParams.get('name_origin')).toBe('16.3725:48.2083:WGS84[dd.ddddd]')
    const body = (await res.json()) as {
      data: { from: { type: string; lat: number }; to: { type: string; lat: number } }
    }
    expect(body.data.from).toMatchObject({ type: 'coordinate', lat: 48.2083 })
    expect(body.data.to).toMatchObject({ type: 'station', lat: 48.17 })
  })

  it('accepts a legacy station id', async () => {
    const res = await buildApp().request('/v1/journeys?from_station=77&to_station=1095')
    expect(res.status).toBe(200)
    expect(requested[0]!.searchParams.get('name_origin')).toBe('60201198')
  })

  it('treats a hidden station as unknown and does not ask upstream', async () => {
    const res = await buildApp().request('/v1/journeys?from_station=1093&to_station=1095')
    expect(res.status).toBe(404)
    expect(requested).toHaveLength(0)
  })

  it('rejects a legacy id that resolves to the destination itself', async () => {
    const res = await buildApp().request('/v1/journeys?from_station=77&to_station=1198')
    expect(res.status).toBe(400)
    expect(requested).toHaveLength(0)
  })

  it('attaches U1 disruptions that are line-wide or at a stop of the ride', async () => {
    await insertU1Disruption('u1-linienweit')
    await insertU1Disruption('u1-reumannplatz', [4102])
    // An RBL we do not know: location unresolved, never attached.
    await insertU1Disruption('u1-unbekannt', [999999])
    const res = await buildApp().request(
      '/v1/journeys?from_station=1198&to_station=1095&time=2026-12-21T08:55:00%2B01:00',
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      data: {
        journeys: Array<{ legs: Array<{ disruption_ids: string[] }> }>
        disruptions: Array<{ id: string; location_scope: string }>
      }
    }
    expect([...body.data.journeys[0]!.legs[0]!.disruption_ids].sort()).toEqual([
      'u1-linienweit',
      'u1-reumannplatz',
    ])
    expect(body.data.disruptions.map((d) => d.id).sort()).toEqual([
      'u1-linienweit',
      'u1-reumannplatz',
    ])
  })
})

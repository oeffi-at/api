// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from 'node:fs'

import { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'
import { pino } from 'pino'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createErrorHandler } from '../../app/error-handler.js'
import type {
  JourneyPlanResult,
  JourneyPlanner,
  JourneyQuery,
} from '../../modules/journeys/domain/journey.js'
import {
  findJourneyStation,
  findStationIdsByDiva,
} from '../../modules/journeys/journey-stations-repository.js'
import { DEFAULT_CACHE_TTLS } from '../../platform/cache/cache-ttls.js'
import { createNoopCache } from '../../platform/cache/noop-cache.js'
import type { DB } from '../../platform/database/types.js'
import { createTrustedProxies } from '../../platform/security/client-ip.js'
import { mapRoutingResponse } from '../../providers/wiener-linien/routing-mapping.js'
import type { DisruptionListItem } from '../../modules/disruptions/disruptions-read-repository.js'
import { toPublicDisruption } from './disruption-model.js'
import { loadLineDisruptions } from './journey-disruptions.js'
import { registerJourneysRoute } from './journeys.route.js'

vi.mock('../../modules/journeys/journey-stations-repository.js', () => ({
  findJourneyStation: vi.fn(),
  findStationIdsByDiva: vi.fn(),
}))

vi.mock('./journey-disruptions.js', () => ({ loadLineDisruptions: vi.fn() }))

function u1Disruption(overrides: Partial<DisruptionListItem> = {}) {
  return toPublicDisruption({
    id: 'u1-verspaetungen-2026-12-21',
    provider: 'wiener-linien',
    operator: { id: 1, slug: 'wiener-linien', name: 'Wiener Linien' },
    kind: 'disruption',
    isNews: false,
    isStopChange: false,
    isCampaign: false,
    category: { id: 1, title: 'Störung', shortName: null },
    title: 'U1: Verspätungen',
    description: 'Unregelmäßige Intervalle.',
    descriptionHtml: 'Unregelmäßige Intervalle.',
    status: 'active',
    startTime: '2026-12-21T07:30:00.000Z',
    endTime: null,
    resumeTime: null,
    firstSeenAt: '2026-12-21T07:31:00.000Z',
    lastChangedAt: '2026-12-21T07:31:00.000Z',
    lastSeenAt: '2026-12-21T07:50:00.000Z',
    effectiveEndTime: null,
    descriptionChangedAt: null,
    impacts: [{ line: 'U1', precision: 'line' }],
    confirmationCount: 0,
    kindMeta: null,
    relatedStopRbls: [],
    ...overrides,
  })
}

const stations = {
  1198: {
    id: 1198,
    name: 'Schwedenplatz',
    municipality: 'Wien',
    diva: 60201198,
    lat: 48.21,
    lon: 16.38,
  },
  1095: {
    id: 1095,
    name: 'Reumannplatz',
    municipality: 'Wien',
    diva: 60201095,
    lat: 48.17,
    lon: 16.38,
  },
  1349: {
    id: 1349,
    name: 'Hauptbahnhof',
    municipality: 'Wien',
    diva: 60201349,
    lat: 48.18,
    lon: 16.38,
  },
  4708: {
    id: 4708,
    name: 'Flughafen Wien',
    municipality: 'Schwechat',
    diva: 60204708,
    lat: 48.12,
    lon: 16.56,
  },
} as const

function fixtureJourneys(name: string) {
  const raw = JSON.parse(
    readFileSync(
      new URL(`../../providers/wiener-linien/fixtures/${name}`, import.meta.url),
      'utf-8',
    ),
  ) as unknown
  const mapped = mapRoutingResponse(raw)
  if (mapped?.kind !== 'journeys') throw new Error('fixture does not map')
  return mapped.journeys
}

function buildApp(result: JourneyPlanResult) {
  const plan = vi
    .fn<(query: JourneyQuery) => Promise<JourneyPlanResult>>()
    .mockResolvedValue(result)
  const planner: JourneyPlanner = { plan }
  const app = new OpenAPIHono()
  registerJourneysRoute(app, {} as Kysely<DB>, planner, createTrustedProxies([]), {
    client: createNoopCache(),
    ttls: DEFAULT_CACHE_TTLS,
  })
  app.onError(createErrorHandler(pino({ level: 'silent' })))
  return { app, plan }
}

beforeEach(() => {
  vi.mocked(loadLineDisruptions).mockReset().mockResolvedValue([])
  vi.mocked(findJourneyStation)
    .mockReset()
    .mockImplementation(async (_db, id) => stations[id as keyof typeof stations] ?? null)
  vi.mocked(findStationIdsByDiva)
    .mockReset()
    .mockImplementation(async (_db, divas) => {
      const known = new Map<number, number>()
      for (const station of Object.values(stations)) {
        if (divas.includes(station.diva)) known.set(station.diva, station.id)
      }
      return known
    })
})

describe('GET /v1/journeys', () => {
  it('asks the planner with DIVAs and Vienna time and returns journeys with station ids', async () => {
    const { app, plan } = buildApp({
      ok: true,
      journeys: fixtureJourneys('wl_routing_trip_direct.json'),
    })
    const res = await app.request(
      '/v1/journeys?from_station=1198&to_station=1095&time=2026-12-21T08:55:30%2B01:00',
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=30')
    expect(plan).toHaveBeenCalledWith({
      from: { kind: 'station', diva: '60201198' },
      to: { kind: 'station', diva: '60201095' },
      // Rounded down to the minute.
      time: new Date('2026-12-21T07:55:00Z'),
      arriveBy: false,
    })
    const body = (await res.json()) as {
      data: {
        from: { id: number }
        journeys: Array<{
          duration_minutes: number
          transfers: number
          legs: Array<Record<string, unknown> & { from: { station_id: number | null } }>
        }>
      }
    }
    expect(body.data.from.id).toBe(1198)
    const [journey] = body.data.journeys
    expect(journey!.duration_minutes).toBe(9)
    expect(journey!.transfers).toBe(0)
    expect(journey!.legs[0]).toMatchObject({
      type: 'transit',
      line: 'U1',
      mode: 'u_bahn',
      operator: 'wiener-linien',
      towards: 'Oberlaa',
      duration_minutes: 9,
      departure: { time_planned: '2026-12-21T08:58:00+01:00', time_real: null },
      from: { name: 'Wien Schwedenplatz', station_id: 1198, platform: '2' },
      to: { station_id: 1095 },
    })
  })

  it('attaches current disruptions to the rides they concern', async () => {
    vi.mocked(loadLineDisruptions).mockResolvedValue([
      u1Disruption(),
      // Starts after both rides have arrived.
      u1Disruption({ id: 'u1-spaeter', startTime: '2026-12-21T12:00:00.000Z' }),
    ])
    const { app } = buildApp({ ok: true, journeys: fixtureJourneys('wl_routing_trip_direct.json') })
    const res = await app.request(
      '/v1/journeys?from_station=1198&to_station=1095&time=2026-12-21T08:55:00%2B01:00',
    )
    expect(res.status).toBe(200)
    expect(vi.mocked(loadLineDisruptions).mock.calls[0]![1]).toContain('U1')
    const body = (await res.json()) as {
      data: {
        journeys: Array<{ legs: Array<{ disruption_ids: string[] }> }>
        disruptions: Array<{ id: string; title: string }>
      }
    }
    expect(body.data.journeys[0]!.legs[0]!.disruption_ids).toEqual(['u1-verspaetungen-2026-12-21'])
    expect(body.data.disruptions).toEqual([
      expect.objectContaining({ id: 'u1-verspaetungen-2026-12-21', title: 'U1: Verspätungen' }),
    ])
  })

  it('returns transfer walks as legs and stops we do not know without station_id', async () => {
    const { app } = buildApp({
      ok: true,
      journeys: fixtureJourneys('wl_routing_trip_tram_sbahn.json'),
    })
    const res = await app.request(
      // Fixed time: without it the fixture's rides lie in the past and get filtered.
      '/v1/journeys?from_station=1349&to_station=4708&time=2026-12-21T08:50:00%2B01:00',
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      data: { journeys: Array<{ legs: Array<Record<string, unknown>> }> }
    }
    const legs = body.data.journeys[0]!.legs
    expect(legs.map((leg) => leg.type)).toEqual(['transit', 'walk', 'transit'])
    expect(legs[1]).toMatchObject({
      line: null,
      duration_minutes: 4,
      intermediate_stops: [],
      disruption_ids: [],
    })
    // St. Marx is not one of the stations in this test.
    expect(legs[1]!.from).toMatchObject({ station_id: null })
  })

  it('returns the course of each leg and the exit to the street', async () => {
    const { app } = buildApp({ ok: true, journeys: fixtureJourneys('wl_routing_trip_exit.json') })
    const res = await app.request(
      '/v1/journeys?from_station=1198&to_lat=48.2045&to_lon=16.3702&time=2027-01-01T13:20:00%2B01:00',
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      data: { journeys: Array<{ legs: Array<{ path: number[][] | null; exit: unknown }> }> }
    }
    const [ride, walk] = body.data.journeys[0]!.legs
    expect(ride!.path![0]).toEqual([16.392835, 48.219734])
    expect(ride!.exit).toBeNull()
    expect(walk!.path!.length).toBeGreaterThan(2)
    expect(walk!.exit).toEqual({
      street: 'Herbert-von-Karajan-Platz',
      lat: 48.202728,
      lon: 16.369451,
    })
  })

  it('passes arrive_by through', async () => {
    const { app, plan } = buildApp({ ok: true, journeys: [] })
    const res = await app.request('/v1/journeys?from_station=1198&to_station=1095&arrive_by=true')
    expect(res.status).toBe(200)
    expect(plan.mock.calls[0]![0].arriveBy).toBe(true)
  })

  it('leaves out journeys departing before the requested time', async () => {
    // The fixture departs 08:58 and 09:02.
    const { app } = buildApp({ ok: true, journeys: fixtureJourneys('wl_routing_trip_direct.json') })
    const res = await app.request(
      '/v1/journeys?from_station=1198&to_station=1095&time=2026-12-21T09:00:00%2B01:00',
    )
    const body = (await res.json()) as {
      data: { journeys: Array<{ departure: { time_planned: string } }> }
    }
    expect(body.data.journeys.map((j) => j.departure.time_planned.slice(11, 16))).toEqual(['09:02'])
  })

  it('with arrive_by, leaves out journeys arriving after the requested time', async () => {
    // Arrivals 09:07 and 09:11.
    const { app } = buildApp({ ok: true, journeys: fixtureJourneys('wl_routing_trip_direct.json') })
    const res = await app.request(
      '/v1/journeys?from_station=1198&to_station=1095&arrive_by=true&time=2026-12-21T09:10:00%2B01:00',
    )
    const body = (await res.json()) as {
      data: { journeys: Array<{ arrival: { time_planned: string } }> }
    }
    expect(body.data.journeys.map((j) => j.arrival.time_planned.slice(11, 16))).toEqual(['09:07'])
  })

  it('rejects the same station as start and destination', async () => {
    const { app, plan } = buildApp({ ok: true, journeys: [] })
    const res = await app.request('/v1/journeys?from_station=1198&to_station=1198')
    expect(res.status).toBe(400)
    expect(plan).not.toHaveBeenCalled()
  })

  it('rejects missing or invalid parameters', async () => {
    const { app } = buildApp({ ok: true, journeys: [] })
    expect((await app.request('/v1/journeys?from_station=1198')).status).toBe(400)
    expect((await app.request('/v1/journeys?from_station=x&to_station=1095')).status).toBe(400)
    expect(
      (await app.request('/v1/journeys?from_station=1198&to_station=1095&time=gestern')).status,
    ).toBe(400)
  })

  it('answers 404 for an unknown station without asking the planner', async () => {
    const { app, plan } = buildApp({ ok: true, journeys: [] })
    const res = await app.request('/v1/journeys?from_station=1198&to_station=999')
    expect(res.status).toBe(404)
    expect(plan).not.toHaveBeenCalled()
  })

  it('answers 404 when the routing service does not know the stop', async () => {
    const { app } = buildApp({ ok: false, reason: 'unknown_place' })
    const res = await app.request('/v1/journeys?from_station=1198&to_station=1095')
    expect(res.status).toBe(404)
  })

  it('answers 503 when the routing service is unavailable', async () => {
    const { app } = buildApp({ ok: false, reason: 'unavailable' })
    const res = await app.request('/v1/journeys?from_station=1198&to_station=1095')
    expect(res.status).toBe(503)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe('upstream_unavailable')
  })

  it('answers 429 after too many searches from one client', async () => {
    const { app } = buildApp({ ok: true, journeys: [] })
    let last = 200
    for (let i = 0; i < 21; i++) {
      last = (
        await app.request(
          `/v1/journeys?from_station=1198&to_station=1095&time=2026-12-21T0${i % 10}:00:00Z`,
        )
      ).status
    }
    expect(last).toBe(429)
  })

  it('accepts a coordinate as start, rounded to 4 decimals, ', async () => {
    const { app, plan } = buildApp({
      ok: true,
      journeys: fixtureJourneys('wl_routing_trip_coord_origin.json'),
    })
    const res = await app.request(
      '/v1/journeys?from_lat=48.208312&from_lon=16.372549&to_station=1198&time=2026-12-19T10:00:00%2B01:00',
    )
    expect(res.status).toBe(200)
    expect(plan.mock.calls[0]![0].from).toEqual({ kind: 'coordinate', lat: 48.2083, lon: 16.3725 })
    expect(plan.mock.calls[0]![0].to).toEqual({ kind: 'station', diva: '60201198' })
    const body = (await res.json()) as {
      data: { from: Record<string, unknown>; to: Record<string, unknown> }
    }
    expect(body.data.from).toEqual({
      type: 'coordinate',
      id: null,
      name: null,
      municipality: null,
      lat: 48.2083,
      lon: 16.3725,
    })
    expect(body.data.to).toMatchObject({ type: 'station', id: 1198, lat: 48.21, lon: 16.38 })
  })

  it('needs exactly one of station or coordinate per end', async () => {
    const { app, plan } = buildApp({ ok: true, journeys: [] })
    const bad = [
      '/v1/journeys?to_station=1095',
      '/v1/journeys?from_station=1198&from_lat=48.2&from_lon=16.3&to_station=1095',
      '/v1/journeys?from_lat=48.2&to_station=1095',
      '/v1/journeys?from_station=1198&to_lon=16.3',
      // Outside Austria.
      '/v1/journeys?from_lat=52.5&from_lon=13.4&to_station=1095',
      // The same coordinate after rounding.
      '/v1/journeys?from_lat=48.20831&from_lon=16.37254&to_lat=48.20829&to_lon=16.37246',
    ]
    for (const url of bad) expect((await app.request(url)).status, url).toBe(400)
    expect(plan).not.toHaveBeenCalled()
  })

  it('answers 503 routing_disabled without a planner (ROUTING_ENABLED=false)', async () => {
    const app = new OpenAPIHono()
    registerJourneysRoute(app, {} as Kysely<DB>, null, createTrustedProxies([]), {
      client: createNoopCache(),
      ttls: DEFAULT_CACHE_TTLS,
    })
    app.onError(createErrorHandler(pino({ level: 'silent' })))
    const res = await app.request('/v1/journeys?from_station=1198&to_station=1095')
    expect(res.status).toBe(503)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe('routing_disabled')
    expect(findJourneyStation).not.toHaveBeenCalled()
  })
})

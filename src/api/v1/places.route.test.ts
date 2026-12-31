// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'
import { pino } from 'pino'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createErrorHandler } from '../../app/error-handler.js'
import type { PlaceFinder, PlaceSearchResult } from '../../modules/journeys/domain/place.js'
import { findStationIdsByDiva } from '../../modules/journeys/journey-stations-repository.js'
import { DEFAULT_CACHE_TTLS } from '../../platform/cache/cache-ttls.js'
import { createNoopCache } from '../../platform/cache/noop-cache.js'
import type { DB } from '../../platform/database/types.js'
import { createTrustedProxies } from '../../platform/security/client-ip.js'
import { registerPlacesRoute } from './places.route.js'

vi.mock('../../modules/journeys/journey-stations-repository.js', () => ({
  findStationIdsByDiva: vi.fn(),
}))

function buildApp(result: PlaceSearchResult) {
  const findPlaces = vi.fn<(text: string) => Promise<PlaceSearchResult>>().mockResolvedValue(result)
  const finder: PlaceFinder = { findPlaces }
  const app = new OpenAPIHono()
  registerPlacesRoute(app, {} as Kysely<DB>, finder, createTrustedProxies([]), {
    client: createNoopCache(),
    ttls: DEFAULT_CACHE_TTLS,
  })
  app.onError(createErrorHandler(pino({ level: 'silent' })))
  return { app, findPlaces }
}

beforeEach(() => {
  vi.mocked(findStationIdsByDiva)
    .mockReset()
    .mockImplementation(async (_db, divas) =>
      divas.includes(60201320) ? new Map([[60201320, 1320]]) : new Map(),
    )
})

describe('GET /v1/places', () => {
  it('returns stations with our station id, other stops and addresses with coordinates', async () => {
    const { app, findPlaces } = buildApp({
      ok: true,
      places: [
        {
          kind: 'station',
          name: 'Stephansplatz',
          locality: 'Wien',
          diva: '60201320',
          lat: 48.2,
          lon: 16.37,
        },
        {
          kind: 'station',
          name: 'Bahnhof',
          locality: 'Baden bei Wien',
          diva: '60203101',
          lat: 48.0,
          lon: 16.24,
        },
        {
          kind: 'address',
          name: 'Stephansplatz 3',
          locality: 'Wien',
          diva: null,
          lat: 48.21,
          lon: 16.37,
        },
      ],
    })
    const res = await app.request('/v1/places?q=%20%20Stephans%20%20platz%20')
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=300')
    // Trimmed and with single spaces.
    expect(findPlaces).toHaveBeenCalledWith('Stephans platz')
    const body = (await res.json()) as { data: Array<Record<string, unknown>> }
    expect(body.data).toEqual([
      {
        type: 'station',
        name: 'Stephansplatz',
        locality: 'Wien',
        station_id: 1320,
        lat: 48.2,
        lon: 16.37,
      },
      {
        type: 'station',
        name: 'Bahnhof',
        locality: 'Baden bei Wien',
        station_id: null,
        lat: 48.0,
        lon: 16.24,
      },
      {
        type: 'address',
        name: 'Stephansplatz 3',
        locality: 'Wien',
        station_id: null,
        lat: 48.21,
        lon: 16.37,
      },
    ])
  })

  it('rejects a missing, too short or too long query', async () => {
    const { app, findPlaces } = buildApp({ ok: true, places: [] })
    expect((await app.request('/v1/places')).status).toBe(400)
    expect((await app.request('/v1/places?q=%20ab%20')).status).toBe(400)
    expect((await app.request(`/v1/places?q=${'a'.repeat(101)}`)).status).toBe(400)
    expect(findPlaces).not.toHaveBeenCalled()
  })

  it('answers 503 when the routing service is unavailable', async () => {
    const { app } = buildApp({ ok: false, reason: 'unavailable' })
    const res = await app.request('/v1/places?q=Prater')
    expect(res.status).toBe(503)
  })

  it('answers 429 after too many searches from one client', async () => {
    const { app } = buildApp({ ok: true, places: [] })
    let last = 200
    for (let i = 0; i < 61; i++) last = (await app.request(`/v1/places?q=Ort${i}`)).status
    expect(last).toBe(429)
  })

  it('answers 503 routing_disabled without a finder (ROUTING_ENABLED=false)', async () => {
    const app = new OpenAPIHono()
    registerPlacesRoute(app, {} as Kysely<DB>, null, createTrustedProxies([]), {
      client: createNoopCache(),
      ttls: DEFAULT_CACHE_TTLS,
    })
    app.onError(createErrorHandler(pino({ level: 'silent' })))
    const res = await app.request('/v1/places?q=Prater')
    expect(res.status).toBe(503)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe('routing_disabled')
  })
})

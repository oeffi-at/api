// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildRoutingUrl, buildStopFinderUrl, WienerLinienRoutingClient } from './routing-client.js'
import type { JourneyQuery } from '../../modules/journeys/domain/journey.js'

vi.mock('../../platform/http/safe-http-client.js', () => ({
  safeFetchWithOutcome: vi.fn(),
}))
const { safeFetchWithOutcome } = await import('../../platform/http/safe-http-client.js')

const BASE = 'https://routing.example/ogd_routing/XML_TRIP_REQUEST2'
const client = new WienerLinienRoutingClient({
  baseUrl: BASE,
  connectTimeoutMs: 1000,
  totalTimeoutMs: 1000,
  maxBytes: 1024 * 1024,
})

const query: JourneyQuery = {
  from: { kind: 'coordinate', lat: 48.208312345, lon: 16.372498765 },
  to: { kind: 'station', diva: '60201095' },
  // 2026-12-21 09:00 in Vienna (UTC+1)
  time: new Date('2026-12-21T08:00:00Z'),
  arriveBy: false,
}

function respond(body: string) {
  vi.mocked(safeFetchWithOutcome).mockResolvedValue({
    ok: true,
    result: { body: Buffer.from(body), finalUrl: BASE, status: 200 },
  })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('buildRoutingUrl', () => {
  it('sends Vienna wall-clock time, rounds coordinates and uses stop ids', () => {
    const url = buildRoutingUrl(BASE, query)
    expect(url.searchParams.get('itdDate')).toBe('20261221')
    expect(url.searchParams.get('itdTime')).toBe('0900')
    expect(url.searchParams.get('itdTripDateTimeDepArr')).toBe('dep')
    expect(url.searchParams.get('type_origin')).toBe('coord')
    expect(url.searchParams.get('name_origin')).toBe('16.3725:48.2083:WGS84[dd.ddddd]')
    expect(url.searchParams.get('type_destination')).toBe('stopID')
    expect(url.searchParams.get('name_destination')).toBe('60201095')
    expect(url.searchParams.get('outputFormat')).toBe('JSON')
  })

  it('asks for arrival time when arriveBy is set', () => {
    const url = buildRoutingUrl(BASE, { ...query, arriveBy: true })
    expect(url.searchParams.get('itdTripDateTimeDepArr')).toBe('arr')
  })
})

describe('WienerLinienRoutingClient', () => {
  it('returns journeys from a real captured response', async () => {
    respond(
      readFileSync(new URL('./fixtures/wl_routing_trip_direct.json', import.meta.url), 'utf-8'),
    )
    const result = await client.plan(query)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.journeys.length).toBeGreaterThan(0)
    expect(vi.mocked(safeFetchWithOutcome).mock.calls[0]![1]).toMatchObject({
      allowedHosts: ['routing.example'],
      maxRetries: 0,
    })
  })

  it('reports an unknown stop', async () => {
    respond(
      readFileSync(
        new URL('./fixtures/wl_routing_trip_stop_invalid.json', import.meta.url),
        'utf-8',
      ),
    )
    expect(await client.plan(query)).toEqual({ ok: false, reason: 'unknown_place' })
  })

  it('is unavailable on network failure, without logging start or destination', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(safeFetchWithOutcome).mockResolvedValue({ ok: false, reason: 'timeout' })
    expect(await client.plan(query)).toEqual({ ok: false, reason: 'unavailable' })
    const logged = JSON.stringify(log.mock.calls)
    expect(logged).not.toContain('16.37')
    expect(logged).not.toContain('60201095')
  })

  it('is unavailable on non-JSON and on an unexpected structure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    respond('<html>Wartung</html>')
    expect(await client.plan(query)).toEqual({ ok: false, reason: 'unavailable' })
    respond(JSON.stringify({ trips: [{ legs: 'x' }] }))
    expect(await client.plan(query)).toEqual({ ok: false, reason: 'unavailable' })
  })
})

describe('findPlaces', () => {
  it('asks the stopfinder next to the trip request for stops, streets and addresses', () => {
    const url = buildStopFinderUrl(BASE, 'Mariahilfer Straße 10')
    expect(url.pathname).toBe('/ogd_routing/XML_STOPFINDER_REQUEST')
    expect(url.searchParams.get('name_sf')).toBe('Mariahilfer Straße 10')
    expect(url.searchParams.get('anyObjFilter_sf')).toBe('14')
    expect(url.searchParams.get('outputFormat')).toBe('JSON')
  })

  it('maps the answer', async () => {
    respond(readFileSync(new URL('./fixtures/wl_stopfinder_single.json', import.meta.url), 'utf-8'))
    const result = await client.findPlaces('Stephansplatz')
    expect(result).toMatchObject({ ok: true, places: [{ kind: 'station', diva: '60201320' }] })
  })

  it('reports an unreadable answer as unavailable', async () => {
    respond('{"stopFinder":{}}')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await client.findPlaces('Stephansplatz')).toEqual({ ok: false, reason: 'unavailable' })
  })
})

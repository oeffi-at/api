// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'
import { pino } from 'pino'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  recordSourceSuccess,
  recordSourceError,
} from '../../modules/source-health/source-status.js'
import { createErrorHandler } from '../../app/error-handler.js'
import {
  findMonitorStationWithPlatforms,
  listMonitorStationDirectory,
} from '../../modules/monitor/monitor-repository.js'
import type * as MonitorRepository from '../../modules/monitor/monitor-repository.js'
import type * as LinesRepository from '../../modules/lines/lines-repository.js'
import type * as DisruptionsReadRepository from '../../modules/disruptions/disruptions-read-repository.js'
import { DEFAULT_CACHE_TTLS } from '../../platform/cache/cache-ttls.js'
import { createNoopCache } from '../../platform/cache/noop-cache.js'
import type { CacheClient } from '../../platform/cache/cache-client.js'
import type { DB } from '../../platform/database/types.js'
import { createTrustedProxies } from '../../platform/security/client-ip.js'
import { WienerLinienMonitorRealtimeClient } from '../../providers/wiener-linien/monitor-realtime-client.js'
import { departureBelongsToPlatform, registerMonitorRoute } from './monitor.route.js'

vi.mock('../../modules/monitor/monitor-repository.js', async (importOriginal) => ({
  ...(await importOriginal<typeof MonitorRepository>()),
  findMonitorStationWithPlatforms: vi.fn(),
  listMonitorStationDirectory: vi.fn(),
}))

vi.mock('../../modules/lines/lines-repository.js', async (importOriginal) => ({
  ...(await importOriginal<typeof LinesRepository>()),
  listLines: vi.fn().mockResolvedValue([]),
}))

vi.mock('../../modules/disruptions/disruptions-read-repository.js', async (importOriginal) => ({
  ...(await importOriginal<typeof DisruptionsReadRepository>()),
  listDisruptions: vi.fn().mockResolvedValue({ items: [], totalItems: 0 }),
}))

vi.mock('../../modules/source-health/source-status.js', () => ({
  recordSourceSuccess: vi.fn().mockResolvedValue(undefined),
  recordSourceError: vi.fn().mockResolvedValue(undefined),
}))

const station = {
  id: 123,
  name: 'Teststation',
  municipality: 'Wien',
  platforms: [
    { id: 1, rbl: 456, lineName: '1A', wlLineId: 401, direction: 'H', platformLabel: '1' },
  ],
}

function memoryCache(): CacheClient {
  const store = new Map<string, string>()
  return {
    enabled: true,
    async get(key) {
      return store.get(key) ?? null
    },
    async set(key, value) {
      store.set(key, value)
    },
    async del(key) {
      store.delete(key)
    },
    async incrementWindow() {
      return null
    },
    async readNamespace() {
      return '0'
    },
    async bumpNamespace() {},
    async close() {},
  }
}

function buildApp(cacheClient: CacheClient = createNoopCache()) {
  const client = new WienerLinienMonitorRealtimeClient({
    baseUrl: 'https://realtime.example/monitor',
    connectTimeoutMs: 1000,
    totalTimeoutMs: 1000,
    maxBytes: 1024,
  })
  const fetchDepartures = vi.spyOn(client, 'fetchDepartures').mockResolvedValue(null)
  const app = new OpenAPIHono()
  registerMonitorRoute(app, {} as Kysely<DB>, client, createTrustedProxies([]), {
    client: cacheClient,
    ttls: DEFAULT_CACHE_TTLS,
  })
  app.onError(createErrorHandler(pino({ level: 'silent' })))
  return { app, fetchDepartures }
}

beforeEach(() => {
  vi.mocked(recordSourceSuccess).mockReset().mockResolvedValue(undefined)
  vi.mocked(recordSourceError).mockReset().mockResolvedValue(undefined)
  vi.mocked(findMonitorStationWithPlatforms).mockReset().mockResolvedValue(station)
  vi.mocked(listMonitorStationDirectory)
    .mockReset()
    .mockResolvedValue([
      { id: 123, name: 'Teststation', municipality: 'Wien', lat: 48.2, lon: 16.3, lines: ['1A'] },
    ])
})

describe('monitor rate limit', () => {
  it.each(['departures', 'disruptions'])(
    'answers 429 with Retry-After (1..60 s) on /stations/{id}/%s',
    async (suffix) => {
      const { app } = buildApp()
      let last: Response | undefined
      for (let i = 0; i < 61; i++) {
        last = await app.request(`/v1/monitor/stations/123/${suffix}`)
      }

      expect(last?.status).toBe(429)
      const retryAfter = Number(last?.headers.get('Retry-After'))
      expect(Number.isInteger(retryAfter)).toBe(true)
      expect(retryAfter).toBeGreaterThanOrEqual(1)
      expect(retryAfter).toBeLessThanOrEqual(60)
    },
  )
})

describe('public monitor station directory', () => {
  it('is location-independent and cached publicly for five minutes', async () => {
    const { app } = buildApp(memoryCache())

    const first = await app.request('/v1/monitor/stations/directory')
    const second = await app.request('/v1/monitor/stations/directory')

    expect(first.status).toBe(200)
    expect(first.headers.get('cache-control')).toBe('public, max-age=300')
    expect(await first.json()).toEqual({
      data: [
        { id: 123, name: 'Teststation', municipality: 'Wien', lat: 48.2, lon: 16.3, lines: ['1A'] },
      ],
    })
    expect(second.status).toBe(200)
    expect(listMonitorStationDirectory).toHaveBeenCalledTimes(1)
  })
})

describe('static monitor station details', () => {
  it('returns station and platforms without querying the live service', async () => {
    const { app, fetchDepartures } = buildApp()
    const response = await app.request('/v1/monitor/stations/123')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        station: { id: 123, name: 'Teststation', municipality: 'Wien' },
        platforms: [{ id: 1, rbl: 456, line_name: '1A', direction: 'H', platform_label: '1' }],
      },
    })
    expect(findMonitorStationWithPlatforms).toHaveBeenCalledWith(expect.anything(), 123)
    expect(fetchDepartures).not.toHaveBeenCalled()
  })

  it('remains available after a live outage without changing the existing error contract', async () => {
    const { app, fetchDepartures } = buildApp()
    const live = await app.request('/v1/monitor/stations/123/departures')
    expect(live.status).toBe(404)
    expect(await live.json()).toMatchObject({
      error: {
        code: 'not_found',
        message: 'Wiener Linien real-time monitor is currently unreachable',
      },
    })
    const details = await app.request('/v1/monitor/stations/123')
    expect(details.status).toBe(200)
    expect(await details.json()).toHaveProperty('data.station.name', 'Teststation')
    expect(fetchDepartures).toHaveBeenCalledTimes(1)
  })

  it('returns not_found for an unknown or hidden station', async () => {
    vi.mocked(findMonitorStationWithPlatforms).mockResolvedValue(null)
    const { app, fetchDepartures } = buildApp()
    const response = await app.request('/v1/monitor/stations/999')
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { code: 'not_found' } })
    expect(fetchDepartures).not.toHaveBeenCalled()
  })

  it('keeps station metadata when no platforms are available', async () => {
    vi.mocked(findMonitorStationWithPlatforms).mockResolvedValue({ ...station, platforms: [] })
    const { app } = buildApp()
    const response = await app.request('/v1/monitor/stations/123')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      data: {
        station: { name: 'Teststation' },
        platforms: [],
      },
    })
  })
})

describe('monitor live source status', () => {
  it('records an upstream outage separately from the static directory', async () => {
    const { app } = buildApp()
    expect((await app.request('/v1/monitor/stations/123/departures')).status).toBe(404)
    expect(recordSourceError).toHaveBeenCalledWith(
      expect.anything(),
      'monitor_realtime',
      'wiener-linien',
      expect.stringContaining('Live-Abfahrtszeiten'),
    )
    expect(recordSourceSuccess).not.toHaveBeenCalled()
  })

  it('records a valid empty live response as reachable, then records recovery after failure', async () => {
    const { app, fetchDepartures } = buildApp()
    await app.request('/v1/monitor/stations/123/departures')
    fetchDepartures.mockResolvedValue([])
    expect((await app.request('/v1/monitor/stations/123/departures')).status).toBe(200)
    expect(recordSourceError).toHaveBeenCalledTimes(1)
    expect(recordSourceSuccess).toHaveBeenCalledWith(
      expect.anything(),
      'monitor_realtime',
      'wiener-linien',
    )
  })

  it('does not claim live availability for static requests, missing stations or absent platforms', async () => {
    const { app, fetchDepartures } = buildApp()
    await app.request('/v1/monitor/stations/123')
    vi.mocked(findMonitorStationWithPlatforms).mockResolvedValue(null)
    await app.request('/v1/monitor/stations/999/departures')
    vi.mocked(findMonitorStationWithPlatforms).mockResolvedValue({ ...station, platforms: [] })
    fetchDepartures.mockResolvedValue([])
    await app.request('/v1/monitor/stations/123/departures')
    expect(recordSourceSuccess).not.toHaveBeenCalled()
    expect(recordSourceError).not.toHaveBeenCalled()
  })

  it('does not turn a working live response into an error if health persistence fails', async () => {
    const { app, fetchDepartures } = buildApp()
    fetchDepartures.mockResolvedValue([])
    vi.mocked(recordSourceSuccess).mockRejectedValue(new Error('health write failed'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect((await app.request('/v1/monitor/stations/123/departures')).status).toBe(200)
      expect(log).toHaveBeenCalledOnce()
    } finally {
      log.mockRestore()
    }
  })
})

describe('monitor cache during a database outage', () => {
  it.each([
    ['/v1/monitor/stations/123', 'station details'],
    ['/v1/monitor/stations/123/departures', 'departures'],
    ['/v1/monitor/stations/123/disruptions', 'station disruptions'],
  ])('serves a cached %s response without touching PostgreSQL (%s)', async (path) => {
    const { app, fetchDepartures } = buildApp(memoryCache())
    fetchDepartures.mockResolvedValue([])

    const first = await app.request(path)
    expect(first.status).toBe(200)
    const body = await first.json()
    expect(findMonitorStationWithPlatforms).toHaveBeenCalledTimes(1)

    vi.mocked(findMonitorStationWithPlatforms).mockRejectedValue(new Error('database down'))
    const second = await app.request(path)
    expect(second.status).toBe(200)
    expect(await second.json()).toEqual(body)
    expect(findMonitorStationWithPlatforms).toHaveBeenCalledTimes(1)
  })
})

describe('monitor rate limit', () => {
  it.each([['/v1/monitor/stations/123/departures'], ['/v1/monitor/stations/123/disruptions']])(
    'does not count cache hits (%s)',
    async (path) => {
      const { app, fetchDepartures } = buildApp(memoryCache())
      fetchDepartures.mockResolvedValue([])

      for (let i = 0; i < 100; i++) {
        expect((await app.request(path)).status).toBe(200)
      }
      expect(findMonitorStationWithPlatforms).toHaveBeenCalledTimes(1)
    },
  )

  it('asks Wiener Linien once per station and TTL without Redis', async () => {
    const { app, fetchDepartures } = buildApp(createNoopCache())
    fetchDepartures.mockResolvedValue([])

    const concurrent = await Promise.all(
      Array.from({ length: 5 }, () => app.request('/v1/monitor/stations/123/departures')),
    )
    expect(concurrent.every((res) => res.status === 200)).toBe(true)
    for (let i = 0; i < 100; i++) {
      expect((await app.request('/v1/monitor/stations/123/departures')).status).toBe(200)
    }
    expect(fetchDepartures).toHaveBeenCalledTimes(1)

    await app.request('/v1/monitor/stations/456/departures')
    expect(fetchDepartures).toHaveBeenCalledTimes(2)
  })

  it('does not keep a failed upstream request without Redis', async () => {
    const { app, fetchDepartures } = buildApp(createNoopCache())

    expect((await app.request('/v1/monitor/stations/123/departures')).status).toBe(404)
    fetchDepartures.mockResolvedValue([])
    expect((await app.request('/v1/monitor/stations/123/departures')).status).toBe(200)
  })

  it('limits uncached requests per endpoint and not across endpoints', async () => {
    const { app, fetchDepartures } = buildApp(createNoopCache())
    fetchDepartures.mockResolvedValue([])

    // A different station each time: repeated requests for one station are
    // answered from the process-local departures cache and are free.
    const statuses: number[] = []
    for (let i = 0; i < 61; i++) {
      statuses.push((await app.request(`/v1/monitor/stations/${1000 + i}/departures`)).status)
    }
    expect(statuses.slice(0, 60).every((s) => s === 200)).toBe(true)
    expect(statuses[60]).toBe(429)

    expect((await app.request('/v1/monitor/stations/123/disruptions')).status).toBe(200)
  })
})

describe('departure to platform matching (ADR-0048)', () => {
  const departure = (lineName: string, wlLineId: number | null) => ({
    rbl: 1748,
    lineName,
    wlLineId,
    towards: 'Wien Oper',
    barrierFree: true,
    airConditioned: null,
    countdown: 3,
    timePlanned: '2026-11-25T17:32:00.000+0100',
    timeReal: '2026-11-25T17:35:19.000+0100',
  })

  it('matches by WL LineID even when the feeds spell the line differently', () => {
    expect(
      departureBelongsToPlatform(departure('WLB', 399), { lineName: 'LB', wlLineId: 399 }),
    ).toBe(true)
  })

  it('falls back to the case-insensitive line name without a usable id', () => {
    expect(
      departureBelongsToPlatform(departure('62', null), { lineName: '62', wlLineId: 162 }),
    ).toBe(true)
    expect(
      departureBelongsToPlatform(departure('wlb', 399), { lineName: 'WLB', wlLineId: null }),
    ).toBe(true)
  })

  it('keeps other lines at the same stop point apart', () => {
    expect(
      departureBelongsToPlatform(departure('62', 162), { lineName: 'WLB', wlLineId: 399 }),
    ).toBe(false)
  })

  it('serves Badner Bahn departures on a board still named LB', async () => {
    vi.mocked(findMonitorStationWithPlatforms).mockResolvedValue({
      id: 60200103,
      name: 'Aßmayergasse',
      municipality: 'Wien',
      platforms: [
        { id: 7, rbl: 1748, lineName: 'LB', wlLineId: 399, direction: 'H', platformLabel: null },
        { id: 8, rbl: 1748, lineName: '62', wlLineId: 162, direction: 'H', platformLabel: null },
      ],
    })
    const { app, fetchDepartures } = buildApp()
    fetchDepartures.mockResolvedValue([departure('WLB', 399), departure('62', 162)])

    const response = await app.request('/v1/monitor/stations/60200103/departures')
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      data: { platforms: Array<{ line_name: string; departures: unknown[] }> }
    }
    expect(body.data.platforms.map((p) => [p.line_name, p.departures.length])).toEqual([
      ['LB', 1],
      ['62', 1],
    ])
  })
})

describe('stations and line route outside /v1/monitor (ADR-0054)', () => {
  it('answers on the new paths without deprecation headers', async () => {
    const { app } = buildApp()
    const directory = await app.request('/v1/stations/directory')
    expect(directory.status).toBe(200)
    expect(directory.headers.get('deprecation')).toBeNull()
    const details = await app.request('/v1/stations/123')
    expect(details.status).toBe(200)
    expect(findMonitorStationWithPlatforms).toHaveBeenCalledWith(expect.anything(), 123)
  })

  it('keeps the old paths as deprecated aliases with the same answer', async () => {
    const { app } = buildApp()
    const fresh = await (await app.request('/v1/stations/123')).json()
    const legacy = await app.request('/v1/monitor/stations/123')
    expect(legacy.status).toBe(200)
    expect(await legacy.json()).toEqual(fresh)
    expect(legacy.headers.get('deprecation')).toMatch(/^@\d+$/)
    expect(legacy.headers.get('sunset')).toBe('Wed, 31 Mar 2027 00:00:00 GMT')
    expect(legacy.headers.get('link')).toBe('</v1/stations/123>; rel="successor-version"')
    const directory = await app.request('/v1/monitor/stations/directory')
    expect(directory.status).toBe(200)
    expect(directory.headers.get('link')).toBe('</v1/stations/directory>; rel="successor-version"')
  })

  it('passes errors through the alias unchanged', async () => {
    vi.mocked(findMonitorStationWithPlatforms).mockResolvedValue(null)
    const { app } = buildApp()
    const legacy = await app.request('/v1/monitor/stations/999')
    expect(legacy.status).toBe(404)
    expect(((await legacy.json()) as { error: { code: string } }).error.code).toBe('not_found')
    expect(legacy.headers.get('deprecation')).not.toBeNull()
  })
})

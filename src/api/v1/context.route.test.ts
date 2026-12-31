// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'
import { beforeEach, expect, it, vi } from 'vitest'
import { listSourceStatuses } from '../../modules/source-health/source-status.js'
import { DEFAULT_CACHE_TTLS } from '../../platform/cache/cache-ttls.js'
import { createNoopCache } from '../../platform/cache/noop-cache.js'
import type { DB } from '../../platform/database/types.js'
import { registerContextRoute } from './context.route.js'

vi.mock('../../modules/source-health/source-status.js', () => ({ listSourceStatuses: vi.fn() }))
vi.mock('../../modules/map/map-repository.js', () => ({
  getMapRevision: vi.fn().mockResolvedValue(null),
}))
vi.mock('../../modules/weather/weather-repository.js', () => ({
  findWeather: vi.fn().mockResolvedValue(null),
}))

beforeEach(() => vi.mocked(listSourceStatuses).mockReset().mockResolvedValue([]))

async function sources(routingEnabled = false) {
  const query = {
    select: () => query,
    where: () => query,
    executeTakeFirst: async () => ({ count: '0', max_changed: null }),
  }
  const db = { selectFrom: () => query } as unknown as Kysely<DB>
  const app = new OpenAPIHono()
  registerContextRoute(
    app,
    db,
    { stationId: 'test', hotThresholdCelsius: 30 },
    {
      client: createNoopCache(),
      ttls: DEFAULT_CACHE_TTLS,
    },
    [],
    routingEnabled,
  )
  const response = await app.request('/v1/context')
  expect(response.status).toBe(200)
  const body = (await response.json()) as {
    data: {
      sources: Array<{
        source: string
        status: string
        last_success_at: string | null
        last_attempt_at: string | null
        message: string | null
      }>
    }
  }
  return body.data.sources
}

it('includes a distinct unknown live status before any live attempt', async () => {
  const result = await sources()
  expect(result.find((s) => s.source === 'monitor_realtime')).toMatchObject({
    status: 'stale',
    last_success_at: null,
    last_attempt_at: null,
  })
  expect(result.find((s) => s.source === 'monitor_realtime')!.message).toContain('Live-Abruf')
  expect(result.some((s) => s.source === 'monitor_static')).toBe(true)
})

it('reports a recent outage independently of successful static imports', async () => {
  const now = new Date()
  vi.mocked(listSourceStatuses).mockResolvedValue([
    {
      source: 'monitor_static',
      status: 'ok',
      lastSuccessAt: now,
      lastAttemptAt: now,
      message: null,
    },
    {
      source: 'monitor_realtime',
      status: 'error',
      lastSuccessAt: null,
      lastAttemptAt: now,
      message: 'Live-Abfahrtszeiten nicht erreichbar',
    },
  ])
  const result = await sources()
  expect(result.find((s) => s.source === 'monitor_static')!.status).toBe('ok')
  expect(result.find((s) => s.source === 'monitor_realtime')!.status).toBe('error')
})

it('expires old successes and failures without discarding the observation timestamps', async () => {
  const old = new Date(Date.now() - 121_000)
  for (const status of ['ok', 'error'] as const) {
    vi.mocked(listSourceStatuses).mockResolvedValue([
      { source: 'monitor_realtime', status, lastSuccessAt: old, lastAttemptAt: old, message: null },
    ])
    expect((await sources()).find((s) => s.source === 'monitor_realtime')).toMatchObject({
      status: 'stale',
      last_success_at: old.toISOString(),
      last_attempt_at: old.toISOString(),
    })
  }
})

it('reports a current successful live request as healthy', async () => {
  const now = new Date()
  vi.mocked(listSourceStatuses).mockResolvedValue([
    {
      source: 'monitor_realtime',
      status: 'ok',
      lastSuccessAt: now,
      lastAttemptAt: now,
      message: null,
    },
  ])
  expect((await sources()).find((s) => s.source === 'monitor_realtime')).toMatchObject({
    status: 'ok',
    message: null,
  })
})

it('reports the journey search as disabled while ROUTING_ENABLED is off', async () => {
  const result = await sources(false)
  expect(result.find((s) => s.source === 'routing_wiener_linien')).toMatchObject({
    status: 'disabled',
  })
})

it('reports the last observed journey search status when enabled, without expiring it', async () => {
  expect((await sources(true)).find((s) => s.source === 'routing_wiener_linien')).toMatchObject({
    status: 'stale',
    message: 'Noch keine Verbindungssuche erfasst.',
  })
  const longAgo = new Date(Date.now() - 6 * 3600_000)
  vi.mocked(listSourceStatuses).mockResolvedValue([
    {
      source: 'routing_wiener_linien',
      status: 'error',
      lastSuccessAt: null,
      lastAttemptAt: longAgo,
      message: 'nicht erreichbar',
    },
  ])
  expect((await sources(true)).find((s) => s.source === 'routing_wiener_linien')).toMatchObject({
    status: 'error',
    last_attempt_at: longAgo.toISOString(),
  })
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { OpenAPIHono } from '@hono/zod-openapi'
import { compress } from 'hono/compress'
import { cors } from 'hono/cors'
import type { Kysely } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildNetworkGeoJson, getMapRevision } from '../../modules/map/map-repository.js'
import { DEFAULT_CACHE_TTLS } from '../../platform/cache/cache-ttls.js'
import { createNoopCache } from '../../platform/cache/noop-cache.js'
import type { DB } from '../../platform/database/types.js'
import { registerMapRoute } from './map.route.js'

vi.mock('../../modules/map/map-repository.js', () => ({
  getMapRevision: vi.fn(),
  buildStationsGeoJson: vi.fn(),
  buildNetworkGeoJson: vi.fn(),
}))

// Groß genug, dass `compress()` die Antwort komprimiert.
const features = Array.from({ length: 200 }, (_, id) => ({ type: 'Feature', id }))

beforeEach(() => {
  vi.mocked(getMapRevision).mockReset().mockResolvedValue('abc')
  vi.mocked(buildNetworkGeoJson)
    .mockReset()
    .mockResolvedValue({ type: 'FeatureCollection', features })
})

function request(headers: Record<string, string> = {}) {
  const app = new OpenAPIHono()
  app.use('*', cors({ origin: ['https://example.org'] }))
  app.use('*', compress())
  registerMapRoute(app, {} as Kysely<DB>, { client: createNoopCache(), ttls: DEFAULT_CACHE_TTLS })
  return app.request('/v1/map', { headers })
}

describe('GET /v1/map, If-None-Match', () => {
  it('antwortet mit 304 auf das ETag, das die komprimierte Antwort trägt', async () => {
    const first = await request({ 'Accept-Encoding': 'gzip' })
    expect(first.headers.get('Content-Encoding')).toBe('gzip')
    const etag = first.headers.get('ETag')
    expect(etag).toBe('W/"abc"')

    vi.mocked(buildNetworkGeoJson).mockClear()
    const second = await request({ 'Accept-Encoding': 'gzip', 'If-None-Match': etag! })
    expect(second.status).toBe(304)
    expect(await second.text()).toBe('')
    expect(second.headers.get('Cache-Control')).toBe('public, max-age=3600')
    expect(buildNetworkGeoJson).not.toHaveBeenCalled()
  })

  it.each(['gzip', 'identity'])('304 trägt dieselben Header wie 200 (%s)', async (encoding) => {
    const headers = { 'Accept-Encoding': encoding, Origin: 'https://example.org' }
    const first = await request(headers)
    const second = await request({ ...headers, 'If-None-Match': 'W/"abc"' })
    expect([first.status, second.status]).toEqual([200, 304])
    for (const name of ['ETag', 'Vary', 'Cache-Control']) {
      expect(second.headers.get(name), name).toBe(first.headers.get(name))
    }
    expect(second.headers.get('ETag')).toBe('W/"abc"')
    expect(second.headers.get('Vary')).toContain('Accept-Encoding')
  })

  it.each(['"abc"', 'W/"abc"', '"alt", W/"abc"', '*'])('304 bei %s', async (header) => {
    expect((await request({ 'If-None-Match': header })).status).toBe(304)
  })

  it.each(['"alt"', 'W/"alt"', 'abc'])('200 bei %s', async (header) => {
    expect((await request({ 'If-None-Match': header })).status).toBe(200)
  })

  it('200 ohne ETag, solange es keine Revision gibt', async () => {
    vi.mocked(getMapRevision).mockResolvedValue(null)
    const res = await request({ 'If-None-Match': '*' })
    expect(res.status).toBe(200)
    expect(res.headers.get('ETag')).toBeNull()
  })
})

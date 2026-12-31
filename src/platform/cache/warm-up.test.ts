// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { pino } from 'pino'
import { describe, expect, it, vi } from 'vitest'

import { warmDisruptionCache } from './warm-up.js'

const logger = pino({ level: 'silent' })

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

describe('warmDisruptionCache', () => {
  it('does nothing without CACHE_WARMUP_URL or REDIS_URL', async () => {
    const fetchFn = vi.fn()
    await warmDisruptionCache(
      { REDIS_URL: 'unix:/x', CACHE_WARMUP_URL: undefined },
      logger,
      fetchFn,
    )
    await warmDisruptionCache(
      { REDIS_URL: undefined, CACHE_WARMUP_URL: 'http://127.0.0.1:3000' },
      logger,
      fetchFn,
    )
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('requests every list page like the front page does, then the context', async () => {
    const fetchFn = vi.fn(async (url: string | URL | Request) =>
      String(url).includes('/v1/disruptions')
        ? jsonResponse({ meta: { pagination: { total_pages: 3 } } })
        : jsonResponse({}),
    )
    await warmDisruptionCache(
      { REDIS_URL: 'unix:/x', CACHE_WARMUP_URL: 'http://127.0.0.1:3000/' },
      logger,
      fetchFn as unknown as typeof fetch,
    )
    expect(fetchFn.mock.calls.map(([url]) => String(url))).toEqual([
      'http://127.0.0.1:3000/v1/disruptions?status=active&page=1&per_page=100',
      'http://127.0.0.1:3000/v1/disruptions?status=active&page=2&per_page=100',
      'http://127.0.0.1:3000/v1/disruptions?status=active&page=3&per_page=100',
      'http://127.0.0.1:3000/v1/context',
    ])
  })

  it('does not follow redirects of the configured URL', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({}))
    await warmDisruptionCache(
      { REDIS_URL: 'unix:/x', CACHE_WARMUP_URL: 'http://127.0.0.1:3000' },
      logger,
      fetchFn,
    )
    expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error' })
  })

  it('never throws when the API is unreachable or answers with an error', async () => {
    const config = { REDIS_URL: 'unix:/x', CACHE_WARMUP_URL: 'http://127.0.0.1:3000' }
    await expect(
      warmDisruptionCache(config, logger, vi.fn().mockRejectedValue(new Error('down'))),
    ).resolves.toBeUndefined()
    await expect(
      warmDisruptionCache(config, logger, vi.fn().mockResolvedValue(jsonResponse({}, 500))),
    ).resolves.toBeUndefined()
  })
})

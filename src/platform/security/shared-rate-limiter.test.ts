// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest'

import { createSharedRateLimiter } from './shared-rate-limiter.js'
import { createNoopCache } from '../cache/noop-cache.js'
import type { CacheClient } from '../cache/cache-client.js'

function countingCache(counts = new Map<string, number>()): CacheClient {
  return {
    ...createNoopCache(),
    enabled: true,
    async incrementWindow(key) {
      const next = (counts.get(key) ?? 0) + 1
      counts.set(key, next)
      return next
    },
  }
}

describe('createSharedRateLimiter', () => {
  it('allows up to the limit and rejects beyond it', async () => {
    const limiter = createSharedRateLimiter(countingCache(), 'monitor', 60_000, 2)

    expect((await limiter.check('1.2.3.4')).allowed).toBe(true)
    expect((await limiter.check('1.2.3.4')).allowed).toBe(true)
    expect((await limiter.check('1.2.3.4')).allowed).toBe(false)
  })

  it('counts each client separately', async () => {
    const limiter = createSharedRateLimiter(countingCache(), 'monitor', 60_000, 1)

    expect((await limiter.check('1.2.3.4')).allowed).toBe(true)
    expect((await limiter.check('5.6.7.8')).allowed).toBe(true)
    expect((await limiter.check('1.2.3.4')).allowed).toBe(false)
  })

  it('never puts a raw ip into a key (ADR-0012 point 3)', async () => {
    const counts = new Map<string, number>()
    const limiter = createSharedRateLimiter(countingCache(counts), 'monitor', 60_000, 5)

    await limiter.check('203.0.113.7')

    const keys = [...counts.keys()]
    expect(keys).toHaveLength(1)
    expect(keys[0]).not.toContain('203.0.113.7')
    expect(keys[0]).toMatch(/^rl:monitor:[0-9a-f]{16}:\d+$/)
  })

  it('falls back to the process-local limiter when redis cannot answer', async () => {
    // incrementWindow liefert null = "Redis hat nicht geantwortet". Das darf
    // weder durchlassen noch pauschal abweisen, sondern muss lokal zaehlen.
    const unavailable: CacheClient = { ...createNoopCache(), enabled: true }
    const limiter = createSharedRateLimiter(unavailable, 'monitor', 60_000, 2)

    expect((await limiter.check('1.2.3.4')).allowed).toBe(true)
    expect((await limiter.check('1.2.3.4')).allowed).toBe(true)
    expect((await limiter.check('1.2.3.4')).allowed).toBe(false)
  })

  it('uses the local limiter without a configured redis, exactly as before', async () => {
    const cache = createNoopCache()
    const increment = vi.spyOn(cache, 'incrementWindow')
    const limiter = createSharedRateLimiter(cache, 'confirmations', 60_000, 1)

    expect((await limiter.check('1.2.3.4')).allowed).toBe(true)
    expect((await limiter.check('1.2.3.4')).allowed).toBe(false)
    expect(increment).not.toHaveBeenCalled()
  })

  it('starts a fresh window once the current one has elapsed', async () => {
    vi.useFakeTimers()
    try {
      const limiter = createSharedRateLimiter(countingCache(), 'monitor', 60_000, 1)

      expect((await limiter.check('1.2.3.4')).allowed).toBe(true)
      expect((await limiter.check('1.2.3.4')).allowed).toBe(false)

      vi.advanceTimersByTime(60_001)

      expect((await limiter.check('1.2.3.4')).allowed).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  describe('retryAfterSeconds', () => {
    it('reports the time left in the clock-aligned redis window', async () => {
      vi.useFakeTimers()
      try {
        // 45 s ins 60-s-Fenster (Fenstergrenze bei Vielfachen von 60_000 ms).
        vi.setSystemTime(600_000 + 45_000)
        const limiter = createSharedRateLimiter(countingCache(), 'monitor', 60_000, 1)

        await limiter.check('1.2.3.4')
        const rejected = await limiter.check('1.2.3.4')

        expect(rejected.allowed).toBe(false)
        expect(rejected.retryAfterSeconds).toBe(15)
      } finally {
        vi.useRealTimers()
      }
    })

    it('rounds up and never drops below 1 second at the window edge (redis)', async () => {
      vi.useFakeTimers()
      try {
        vi.setSystemTime(600_000 + 59_999)
        const limiter = createSharedRateLimiter(countingCache(), 'monitor', 60_000, 1)

        await limiter.check('1.2.3.4')
        expect((await limiter.check('1.2.3.4')).retryAfterSeconds).toBe(1)
      } finally {
        vi.useRealTimers()
      }
    })

    it('reports the remaining window time for the process-local path', async () => {
      vi.useFakeTimers()
      try {
        vi.setSystemTime(1_000_000)
        const limiter = createSharedRateLimiter(createNoopCache(), 'confirmations', 60_000, 1)

        await limiter.check('1.2.3.4')
        vi.advanceTimersByTime(20_000)
        const rejected = await limiter.check('1.2.3.4')

        expect(rejected.allowed).toBe(false)
        expect(rejected.retryAfterSeconds).toBe(40)
      } finally {
        vi.useRealTimers()
      }
    })

    it('falls back to the local remaining time when redis cannot answer', async () => {
      const unavailable: CacheClient = { ...createNoopCache(), enabled: true }
      const limiter = createSharedRateLimiter(unavailable, 'monitor', 60_000, 1)

      await limiter.check('1.2.3.4')
      const rejected = await limiter.check('1.2.3.4')

      expect(rejected.allowed).toBe(false)
      expect(rejected.retryAfterSeconds).toBeGreaterThanOrEqual(1)
      expect(rejected.retryAfterSeconds).toBeLessThanOrEqual(60)
    })
  })
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createRateLimiter } from './rate-limiter.js'

describe('createRateLimiter', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('allows up to maxPerWindow requests for a key within the window', () => {
    const limiter = createRateLimiter(1000, 3)
    expect(limiter.allow('a')).toBe(true)
    expect(limiter.allow('a')).toBe(true)
    expect(limiter.allow('a')).toBe(true)
    expect(limiter.allow('a')).toBe(false)
  })

  it('tracks keys independently', () => {
    const limiter = createRateLimiter(1000, 1)
    expect(limiter.allow('a')).toBe(true)
    expect(limiter.allow('b')).toBe(true)
    expect(limiter.allow('a')).toBe(false)
    expect(limiter.allow('b')).toBe(false)
  })

  it('resets a key once its window has elapsed', () => {
    const limiter = createRateLimiter(1000, 1)
    expect(limiter.allow('a')).toBe(true)
    expect(limiter.allow('a')).toBe(false)

    vi.advanceTimersByTime(1001)

    expect(limiter.allow('a')).toBe(true)
  })

  it('sweeps expired entries once the map grows past the sweep threshold', () => {
    const limiter = createRateLimiter(1000, 1, 2)
    expect(limiter.allow('a')).toBe(true)
    expect(limiter.allow('b')).toBe(true)

    vi.advanceTimersByTime(1001)

    // This call triggers a sweep (size 2 >= threshold 2) before recording
    // itself — 'a' and 'b' should both be gone, allowing full quota again.
    expect(limiter.allow('c')).toBe(true)
    expect(limiter.allow('a')).toBe(true)
    expect(limiter.allow('b')).toBe(true)
  })

  it('reports the remaining window time as whole seconds, at least 1', () => {
    const limiter = createRateLimiter(10_000, 1)
    expect(limiter.check('a')).toEqual({ allowed: true, retryAfterSeconds: 10 })

    vi.advanceTimersByTime(2_500)
    expect(limiter.check('a')).toEqual({ allowed: false, retryAfterSeconds: 8 })

    vi.advanceTimersByTime(7_499)
    expect(limiter.check('a')).toEqual({ allowed: false, retryAfterSeconds: 1 })
  })
})

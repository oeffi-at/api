// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { createLocalTtlCache } from './local-ttl-cache.js'

describe('createLocalTtlCache', () => {
  it('keeps a value for the TTL and drops it afterwards', async () => {
    let time = 1_000
    const cache = createLocalTtlCache<number>({ ttlMs: 15_000, maxEntries: 10, now: () => time })

    expect(cache.peek('a')).toBeUndefined()
    expect(await cache.load('a', () => Promise.resolve(1))).toBe(1)
    time += 14_999
    expect(cache.peek('a')).toBe(1)
    time += 1
    expect(cache.peek('a')).toBeUndefined()
  })

  it('shares one produce() between concurrent loads of the same key', async () => {
    const cache = createLocalTtlCache<number>({ ttlMs: 15_000, maxEntries: 10 })
    let calls = 0
    let release: (value: number) => void = () => {}
    const produce = () => {
      calls++
      return new Promise<number>((resolve) => (release = resolve))
    }

    const both = Promise.all([cache.load('a', produce), cache.load('a', produce)])
    release(7)

    expect(await both).toEqual([7, 7])
    expect(calls).toBe(1)
  })

  it('does not store a rejection', async () => {
    const cache = createLocalTtlCache<string>({ ttlMs: 15_000, maxEntries: 10 })

    await expect(cache.load('a', () => Promise.reject(new Error('upstream down')))).rejects.toThrow(
      'upstream down',
    )
    expect(cache.peek('a')).toBeUndefined()
    expect(await cache.load('a', () => Promise.resolve('ok'))).toBe('ok')
  })

  it('drops the oldest entries beyond maxEntries', async () => {
    const cache = createLocalTtlCache<number>({ ttlMs: 15_000, maxEntries: 2 })

    await cache.load('a', () => Promise.resolve(1))
    await cache.load('b', () => Promise.resolve(2))
    await cache.load('c', () => Promise.resolve(3))

    expect(cache.peek('a')).toBeUndefined()
    expect(cache.peek('b')).toBe(2)
    expect(cache.peek('c')).toBe(3)
  })
})

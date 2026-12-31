// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest'

import { cachedGzipText, cachedJson, invalidateJson } from './cached.js'
import { createNoopCache } from './noop-cache.js'
import type { CacheClient } from './cache-client.js'

/** In-Memory-Doppel des CacheClient-Vertrags — kein laufender Redis nötig. */
function fakeCache(overrides: Partial<CacheClient> = {}): CacheClient {
  const store = new Map<string, string>()
  const versions = new Map<string, number>()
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
    async readNamespace(ns) {
      return String(versions.get(ns) ?? 0)
    },
    async bumpNamespace(ns) {
      versions.set(ns, (versions.get(ns) ?? 0) + 1)
    },
    async close() {},
    ...overrides,
  }
}

const SPEC = {
  namespace: 'disruptions',
  key: 'list:abc',
  ttlSeconds: 30,
  maxValueBytes: 1024,
}

describe('cachedJson', () => {
  it('produces on a miss and serves the second call from the cache', async () => {
    const cache = fakeCache()
    const produce = vi.fn().mockResolvedValue({ data: [1, 2, 3] })

    expect(await cachedJson(cache, SPEC, produce)).toEqual({ data: [1, 2, 3] })
    expect(await cachedJson(cache, SPEC, produce)).toEqual({ data: [1, 2, 3] })
    expect(produce).toHaveBeenCalledTimes(1)
  })

  it('bypasses the cache entirely without a configured redis', async () => {
    const produce = vi.fn().mockResolvedValue({ data: 1 })

    await cachedJson(createNoopCache(), SPEC, produce)
    await cachedJson(createNoopCache(), SPEC, produce)

    expect(produce).toHaveBeenCalledTimes(2)
  })

  it('treats ttlSeconds 0 as "this family is switched off"', async () => {
    const cache = fakeCache()
    const produce = vi.fn().mockResolvedValue({ data: 1 })

    await cachedJson(cache, { ...SPEC, ttlSeconds: 0 }, produce)
    await cachedJson(cache, { ...SPEC, ttlSeconds: 0 }, produce)

    expect(produce).toHaveBeenCalledTimes(2)
  })

  it('a namespace bump makes every existing entry unreachable', async () => {
    const cache = fakeCache()
    const produce = vi.fn().mockResolvedValue({ data: 1 })

    await cachedJson(cache, SPEC, produce)
    await cache.bumpNamespace('disruptions')
    await cachedJson(cache, SPEC, produce)

    expect(produce).toHaveBeenCalledTimes(2)
  })

  it('a bump of an unrelated namespace leaves the entry alone', async () => {
    const cache = fakeCache()
    const produce = vi.fn().mockResolvedValue({ data: 1 })

    await cachedJson(cache, SPEC, produce)
    await cache.bumpNamespace('monitor')
    await cachedJson(cache, SPEC, produce)

    expect(produce).toHaveBeenCalledTimes(1)
  })

  it('re-produces rather than failing on a corrupt entry', async () => {
    const cache = fakeCache({
      async get() {
        return '{not json'
      },
    })
    const produce = vi.fn().mockResolvedValue({ data: 1 })

    expect(await cachedJson(cache, SPEC, produce)).toEqual({ data: 1 })
    expect(produce).toHaveBeenCalledTimes(1)
  })

  it('does not store a value larger than the configured limit', async () => {
    const cache = fakeCache()
    const set = vi.spyOn(cache, 'set')
    const produce = vi.fn().mockResolvedValue({ data: 'x'.repeat(2000) })

    await cachedJson(cache, { ...SPEC, maxValueBytes: 100 }, produce)

    expect(set).not.toHaveBeenCalled()
  })

  // Ohne shouldCache landet ein `null` als Negativeintrag im Cache — eine
  // gerade erst importierte Stoerung bliebe dann bis zum Ablauf der TTL
  // unsichtbar (GET /v1/disruptions/{id}).
  it('does not store a value the caller rules out', async () => {
    const cache = fakeCache()
    const set = vi.spyOn(cache, 'set')
    const spec = { ...SPEC, shouldCache: (value: unknown) => value !== null }
    const produce = vi.fn().mockResolvedValue(null)

    expect(await cachedJson(cache, spec, produce)).toBeNull()

    expect(set).not.toHaveBeenCalled()
    // Und der naechste Aufruf fragt wieder die Datenbank, statt die 404
    // aus dem Cache zu wiederholen.
    expect(await cachedJson(cache, spec, produce)).toBeNull()
    expect(produce).toHaveBeenCalledTimes(2)
  })

  it('still stores a value the caller allows', async () => {
    const cache = fakeCache()
    const spec = { ...SPEC, shouldCache: (value: unknown) => value !== null }
    const produce = vi.fn().mockResolvedValue({ id: 'x' })

    await cachedJson(cache, spec, produce)
    await cachedJson(cache, spec, produce)

    expect(produce).toHaveBeenCalledTimes(1)
  })

  it('still answers correctly when the cache refuses every write', async () => {
    const cache = fakeCache({
      async set() {
        /* silently dropped, as the real client does when redis is down */
      },
    })
    const produce = vi.fn().mockResolvedValue({ data: 1 })

    expect(await cachedJson(cache, SPEC, produce)).toEqual({ data: 1 })
    expect(await cachedJson(cache, SPEC, produce)).toEqual({ data: 1 })
    expect(produce).toHaveBeenCalledTimes(2)
  })
})

describe('invalidateJson', () => {
  it('drops exactly the one entry, leaving the rest of the namespace alone', async () => {
    const cache = fakeCache()
    const other = { ...SPEC, key: 'list:other' }
    const produce = vi.fn().mockResolvedValue({ data: 1 })

    await cachedJson(cache, SPEC, produce)
    await cachedJson(cache, other, produce)
    expect(produce).toHaveBeenCalledTimes(2)

    await invalidateJson(cache, SPEC)

    // Der invalidierte Eintrag wird neu erzeugt …
    await cachedJson(cache, SPEC, produce)
    expect(produce).toHaveBeenCalledTimes(3)
    // … der andere nicht. Genau das unterscheidet die gezielte
    // Invalidierung vom Namensraum-Bump.
    await cachedJson(cache, other, produce)
    expect(produce).toHaveBeenCalledTimes(3)
  })

  it('does nothing without a configured cache', async () => {
    await expect(invalidateJson(createNoopCache(), SPEC)).resolves.toBeUndefined()
  })

  it('stays silent when the cache cannot delete', async () => {
    const cache = fakeCache({
      async del() {
        /* silently dropped, as the real client does when redis is down */
      },
    })

    await expect(invalidateJson(cache, SPEC)).resolves.toBeUndefined()
  })
})

describe('cachedGzipText', () => {
  const MAP_SPEC = { namespace: null, key: 'map:abc123', ttlSeconds: 60, maxValueBytes: 1_000_000 }

  it('returns serialized json and reproduces it byte-for-byte from the cache', async () => {
    const cache = fakeCache()
    const value = { data: { revision: 'abc123', stations: [1, 2, 3] } }
    const produce = vi.fn().mockResolvedValue(value)

    const fresh = await cachedGzipText(cache, MAP_SPEC, produce)
    const cached = await cachedGzipText(cache, MAP_SPEC, produce)

    expect(fresh).toBe(JSON.stringify(value))
    expect(cached).toBe(fresh)
    expect(produce).toHaveBeenCalledTimes(1)
  })

  it('stores the value compressed, not as raw json', async () => {
    const cache = fakeCache()
    const set = vi.spyOn(cache, 'set')
    // Stark redundanter Inhalt, wie ihn echtes GeoJSON hat.
    const value = { data: 'a'.repeat(50_000) }

    await cachedGzipText(cache, MAP_SPEC, async () => value)

    const stored = set.mock.calls[0]?.[1] ?? ''
    expect(stored.length).toBeLessThan(JSON.stringify(value).length / 10)
  })

  it('re-produces rather than failing on an entry that is not valid gzip', async () => {
    const cache = fakeCache({
      async get() {
        return 'bm90IGd6aXA='
      },
    })
    const produce = vi.fn().mockResolvedValue({ data: 1 })

    expect(await cachedGzipText(cache, MAP_SPEC, produce)).toBe('{"data":1}')
  })

  it('serializes without touching the cache when it is switched off', async () => {
    const produce = vi.fn().mockResolvedValue({ data: 1 })

    expect(await cachedGzipText(createNoopCache(), MAP_SPEC, produce)).toBe('{"data":1}')
  })
})

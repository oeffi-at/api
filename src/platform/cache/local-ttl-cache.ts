// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

export interface LocalTtlCacheOptions {
  ttlMs: number
  /** Oldest entries are dropped beyond this. */
  maxEntries: number
  now?: () => number
}

export interface LocalTtlCache<T> {
  /** The stored value, or `undefined` when missing or expired. */
  peek(key: string): T | undefined
  /**
   * Produces and stores the value. Concurrent calls for the same key share
   * one `produce()`. A rejection is passed on and never stored.
   */
  load(key: string, produce: () => Promise<T>): Promise<T>
}

/**
 * A small in-process cache for one API process (there is
 * exactly one). It is not a replacement for the optional
 * Redis cache (ADR-0021): there is no invalidation, only a short TTL. Meant
 * for values that are expensive against a third party and may be this old
 * anyway — the Wiener Linien live departures (api/v1/monitor.route.ts).
 */
export function createLocalTtlCache<T>(options: LocalTtlCacheOptions): LocalTtlCache<T> {
  const now = options.now ?? Date.now
  const entries = new Map<string, { value: T; expiresAt: number }>()
  const pending = new Map<string, Promise<T>>()

  function peek(key: string): T | undefined {
    const entry = entries.get(key)
    if (!entry) {
      return undefined
    }
    if (now() >= entry.expiresAt) {
      entries.delete(key)
      return undefined
    }
    return entry.value
  }

  function store(key: string, value: T): void {
    // Re-insert so the Map's insertion order is the eviction order.
    entries.delete(key)
    entries.set(key, { value, expiresAt: now() + options.ttlMs })
    while (entries.size > options.maxEntries) {
      const oldest = entries.keys().next()
      if (oldest.done) {
        break
      }
      entries.delete(oldest.value)
    }
  }

  function load(key: string, produce: () => Promise<T>): Promise<T> {
    const running = pending.get(key)
    if (running) {
      return running
    }
    const run = produce()
      .then((value) => {
        store(key, value)
        return value
      })
      .finally(() => {
        pending.delete(key)
      })
    pending.set(key, run)
    return run
  }

  return { peek, load }
}

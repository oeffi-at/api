// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import pino from 'pino'
import type { Logger } from 'pino'
import { describe, expect, it, vi } from 'vitest'

import { RedisCacheClient } from './cache-client.js'
import type { RedisCommands } from './cache-client.js'
import { createNoopCache } from './noop-cache.js'

const logger = pino({ level: 'silent' })

function workingRedis(store = new Map<string, string>()): RedisCommands {
  return {
    get: async (key) => store.get(key) ?? null,
    set: async (key, value) => {
      store.set(key, value)
      return 'OK'
    },
    del: async (key) => (store.delete(key) ? 1 : 0),
    incr: async (key) => {
      const next = Number(store.get(key) ?? '0') + 1
      store.set(key, String(next))
      return next
    },
    expire: async () => 1,
    close: async () => {},
  }
}

function brokenRedis(): RedisCommands {
  const boom = () => Promise.reject(new Error('connection refused'))
  return {
    get: boom,
    set: boom,
    del: boom,
    incr: boom,
    expire: boom,
    close: boom,
  }
}

function build(commands: RedisCommands, timeoutMs = 100): RedisCacheClient {
  return new RedisCacheClient(commands, logger, 'oeffi:', timeoutMs)
}

describe('RedisCacheClient', () => {
  it('prefixes every key, so other projects on the shared account instance stay untouched', async () => {
    const store = new Map<string, string>()
    const cache = build(workingRedis(store))

    await cache.set('context', 'value', 10)

    expect([...store.keys()]).toEqual(['oeffi:context'])
    expect(await cache.get('context')).toBe('value')
  })

  it('sets an expiry on every written value', async () => {
    const commands = workingRedis()
    const set = vi.spyOn(commands, 'set')
    await build(commands).set('k', 'v', 42)

    expect(set).toHaveBeenCalledWith('oeffi:k', 'v', { EX: 42 })
  })

  // Die eigentliche Anforderung: ein kaputter Redis darf nie eine Anfrage
  // oder einen Importlauf kippen — jede Operation degradiert still.
  describe('degradation when redis is unreachable', () => {
    it('reports a miss instead of throwing', async () => {
      await expect(build(brokenRedis()).get('k')).resolves.toBeNull()
    })

    it('swallows a failed write', async () => {
      await expect(build(brokenRedis()).set('k', 'v', 10)).resolves.toBeUndefined()
    })

    it('returns null from incrementWindow, so the caller falls back to its local limiter', async () => {
      await expect(build(brokenRedis()).incrementWindow('k', 60)).resolves.toBeNull()
    })

    it('reports namespace version 0 rather than failing the route', async () => {
      await expect(build(brokenRedis()).readNamespace('disruptions')).resolves.toBe('0')
    })

    it('swallows a failed namespace bump, so an import job still counts as successful', async () => {
      await expect(build(brokenRedis()).bumpNamespace('disruptions')).resolves.toBeUndefined()
    })

    it('swallows a failed delete, so the write it followed still succeeds', async () => {
      await expect(build(brokenRedis()).del('some-key')).resolves.toBeUndefined()
    })
  })

  it('gives up on a command that hangs, rather than slowing the request down with it', async () => {
    const hanging: RedisCommands = {
      ...workingRedis(),
      get: () => new Promise(() => {}),
    }

    await expect(build(hanging, 20).get('k')).resolves.toBeNull()
  })

  it('sets the expiry only on the first hit of a window, so it cannot be extended forever', async () => {
    const commands = workingRedis()
    const expire = vi.spyOn(commands, 'expire')
    const cache = build(commands)

    expect(await cache.incrementWindow('rl:a', 60)).toBe(1)
    expect(await cache.incrementWindow('rl:a', 60)).toBe(2)

    expect(expire).toHaveBeenCalledTimes(1)
    expect(expire).toHaveBeenCalledWith('oeffi:rl:a', 60, 'NX')
  })

  it('deletes a single prefixed key', async () => {
    const store = new Map<string, string>()
    const cache = build(workingRedis(store))

    await cache.set('a', '1', 30)
    await cache.set('b', '2', 30)
    await cache.del('a')

    expect(await cache.get('a')).toBeNull()
    expect(await cache.get('b')).toBe('2')
  })

  it('counts namespace versions upwards', async () => {
    const cache = build(workingRedis())

    expect(await cache.readNamespace('disruptions')).toBe('0')
    await cache.bumpNamespace('disruptions')
    expect(await cache.readNamespace('disruptions')).toBe('1')
  })

  it('logs an unreachable cache at most once per minute', async () => {
    const warn = vi.fn()
    const cache = new RedisCacheClient(brokenRedis(), { warn } as unknown as Logger, 'oeffi:', 100)

    await cache.get('a')
    await cache.get('b')
    await cache.get('c')

    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('createNoopCache', () => {
  it('reports itself as disabled so callers can skip the cache path entirely', () => {
    expect(createNoopCache().enabled).toBe(false)
  })

  it('never returns a value, so every caller falls through to postgres', async () => {
    const cache = createNoopCache()
    await cache.set('k', 'v', 10)

    expect(await cache.get('k')).toBeNull()
    expect(await cache.incrementWindow('k', 60)).toBeNull()
    expect(await cache.readNamespace('disruptions')).toBe('0')
  })
})

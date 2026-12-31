// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { parseRedisUrl } from './redis-url.js'

describe('parseRedisUrl', () => {
  it('reads a unix socket', () => {
    expect(parseRedisUrl('unix:/tmp/redis/redis.sock')).toEqual({
      socket: { path: '/tmp/redis/redis.sock' },
    })
  })

  it('accepts a bare absolute socket path', () => {
    expect(parseRedisUrl('/tmp/redis.sock')).toEqual({ socket: { path: '/tmp/redis.sock' } })
  })

  it('passes a TCP url through for local development and CI', () => {
    expect(parseRedisUrl('redis://localhost:6379')).toEqual({ url: 'redis://localhost:6379' })
    expect(parseRedisUrl('rediss://cache.example:6380')).toEqual({
      url: 'rediss://cache.example:6380',
    })
  })

  it('carries the database index through both forms', () => {
    expect(parseRedisUrl('unix:/tmp/redis_a/redis.sock', 3)).toEqual({
      database: 3,
      socket: { path: '/tmp/redis_a/redis.sock' },
    })
    expect(parseRedisUrl('redis://localhost:6379', 3)).toEqual({
      database: 3,
      url: 'redis://localhost:6379',
    })
  })

  it('omits the database entirely when none is given', () => {
    expect(parseRedisUrl('redis://localhost:6379')).not.toHaveProperty('database')
  })

  it('trims surrounding whitespace (a pasted .env line)', () => {
    expect(parseRedisUrl('  redis://localhost:6379  ')).toEqual({ url: 'redis://localhost:6379' })
  })

  it('rejects a relative socket path rather than silently building a broken client', () => {
    expect(() => parseRedisUrl('unix:run/redis.sock')).toThrow(/absolute socket path/)
  })

  it('rejects an unknown scheme', () => {
    expect(() => parseRedisUrl('http://localhost:6379')).toThrow(/expected/)
  })

  it('rejects an empty value', () => {
    expect(() => parseRedisUrl('   ')).toThrow(/empty/)
  })
})

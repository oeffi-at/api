// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { AddressInfo } from 'node:net'

import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'

import {
  DEFAULT_TRUSTED_PROXY_IPS,
  createTrustedProxies,
  getClientIp,
  normalizeIp,
} from './client-ip.js'
import type { TrustedProxies } from './client-ip.js'

/**
 * These go through a real listening socket rather than Hono's
 * `app.request()` helper: the whole point of the trust boundary is the
 * peer address, and the in-memory helper has no socket at all. Requests
 * arrive from loopback, so "peer is trusted" is expressed by the default
 * set and "peer is untrusted" by a set that deliberately excludes it.
 */
async function clientIpFor(
  trustedProxies: TrustedProxies,
  headers: Record<string, string>,
): Promise<string> {
  const app = new Hono()
  app.get('/', (c) => c.text(getClientIp(c, trustedProxies)))

  const server = serve({ fetch: app.fetch, port: 0 })
  try {
    await new Promise<void>((resolve) => server.once('listening', () => resolve()))
    const { port } = server.address() as AddressInfo
    const res = await fetch(`http://127.0.0.1:${port}/`, { headers })
    return await res.text()
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

const TRUSTS_LOOPBACK = createTrustedProxies(DEFAULT_TRUSTED_PROXY_IPS)
/** Deliberately excludes loopback, so the test client is an untrusted peer. */
const TRUSTS_NOBODY_HERE = createTrustedProxies(['192.0.2.0/24'])

describe('normalizeIp', () => {
  it('unwraps the IPv4-mapped IPv6 form Node reports on a dual-stack socket', () => {
    expect(normalizeIp('::ffff:127.0.0.1')).toBe('127.0.0.1')
  })

  it('strips a port from both the plain and the bracketed form', () => {
    expect(normalizeIp('203.0.113.7:443')).toBe('203.0.113.7')
    expect(normalizeIp('[2001:db8::1]:443')).toBe('2001:db8::1')
  })

  it('passes plain addresses through and rejects anything that is not one', () => {
    expect(normalizeIp('203.0.113.7')).toBe('203.0.113.7')
    expect(normalizeIp('2001:db8::1')).toBe('2001:db8::1')
    expect(normalizeIp('not-an-ip')).toBeNull()
    expect(normalizeIp('')).toBeNull()
  })
})

describe('createTrustedProxies', () => {
  it('matches inside a CIDR range and not outside it', () => {
    const trusted = createTrustedProxies(['10.0.0.0/8'])
    expect(trusted.check('10.1.2.3')).toBe(true)
    expect(trusted.check('11.0.0.1')).toBe(false)
  })

  it('matches a single address entry', () => {
    const trusted = createTrustedProxies(['203.0.113.7'])
    expect(trusted.check('203.0.113.7')).toBe(true)
    expect(trusted.check('203.0.113.8')).toBe(false)
  })

  it('covers loopback and private space by default, but nothing public', () => {
    expect(TRUSTS_LOOPBACK.check('127.0.0.1')).toBe(true)
    expect(TRUSTS_LOOPBACK.check('::1')).toBe(true)
    expect(TRUSTS_LOOPBACK.check('10.1.2.3')).toBe(true)
    expect(TRUSTS_LOOPBACK.check('192.168.1.1')).toBe(true)
    expect(TRUSTS_LOOPBACK.check('203.0.113.7')).toBe(false)
  })

  it('rejects a malformed entry at construction rather than silently ignoring it', () => {
    expect(() => createTrustedProxies(['not-an-ip'])).toThrow(/Invalid trusted proxy/)
    expect(() => createTrustedProxies(['10.0.0.0/99'])).toThrow(/Invalid trusted proxy/)
  })
})

describe('getClientIp', () => {
  it('ignores a spoofed X-Forwarded-For from an untrusted peer', async () => {
    const ip = await clientIpFor(TRUSTS_NOBODY_HERE, { 'x-forwarded-for': '198.51.100.23' })

    expect(ip).toBe('127.0.0.1')
  })

  it('ignores a spoofed X-Real-IP from an untrusted peer', async () => {
    const ip = await clientIpFor(TRUSTS_NOBODY_HERE, { 'x-real-ip': '198.51.100.23' })

    expect(ip).toBe('127.0.0.1')
  })

  it('gives an untrusted peer the same identity no matter what it claims', async () => {
    // The abuse this guards against: a fresh rate-limit bucket and a fresh
    // dedup hash per request, just by varying a header.
    const first = await clientIpFor(TRUSTS_NOBODY_HERE, { 'x-forwarded-for': '198.51.100.1' })
    const second = await clientIpFor(TRUSTS_NOBODY_HERE, { 'x-forwarded-for': '198.51.100.2' })

    expect(first).toBe(second)
  })

  it('believes X-Forwarded-For from a trusted peer', async () => {
    const ip = await clientIpFor(TRUSTS_LOOPBACK, { 'x-forwarded-for': '198.51.100.23' })

    expect(ip).toBe('198.51.100.23')
  })

  it('takes the rightmost untrusted hop, so a client cannot prepend its own', async () => {
    const ip = await clientIpFor(TRUSTS_LOOPBACK, {
      'x-forwarded-for': '203.0.113.9, 198.51.100.23, 10.0.0.7',
    })

    // 10.0.0.7 is a trusted hop; 198.51.100.23 is what that hop saw. The
    // leading 203.0.113.9 is whatever the client chose to send.
    expect(ip).toBe('198.51.100.23')
  })

  it('falls back to X-Real-IP for a trusted peer that sends no X-Forwarded-For', async () => {
    const ip = await clientIpFor(TRUSTS_LOOPBACK, { 'x-real-ip': '198.51.100.23' })

    expect(ip).toBe('198.51.100.23')
  })

  it('falls back to the peer address when a trusted peer sends a malformed header', async () => {
    const ip = await clientIpFor(TRUSTS_LOOPBACK, { 'x-forwarded-for': 'not-an-ip' })

    expect(ip).toBe('127.0.0.1')
  })

  it('uses the peer address when a trusted peer sends no forwarding header at all', async () => {
    const ip = await clientIpFor(TRUSTS_LOOPBACK, {})

    expect(ip).toBe('127.0.0.1')
  })

  it('returns a shared bucket when there is no socket to inspect', async () => {
    const app = new Hono()
    app.get('/', (c) => c.text(getClientIp(c, TRUSTS_LOOPBACK)))

    // Hono's in-memory test helper — no connection info is available.
    const res = await app.request('/', { headers: { 'x-forwarded-for': '198.51.100.23' } })

    expect(await res.text()).toBe('unknown')
  })
})

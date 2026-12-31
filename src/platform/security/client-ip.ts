// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { BlockList, isIP, isIPv4 } from 'node:net'

import { getConnInfo } from '@hono/node-server/conninfo'
import type { Context } from 'hono'

/**
 * Client identification for rate-limiting and confirmation dedup
 * (ADR-0012 §2/§3) — never an authoritative identity, but it does have to
 * be one an ordinary client cannot choose for itself.
 *
 * `X-Forwarded-For` and `X-Real-IP` are read only when the peer that opened
 * the socket is itself a trusted proxy; otherwise the socket address is the
 * identity and the headers are ignored. The trusted set defaults to loopback
 * plus the private/link-local ranges and can be set with
 * `TRUSTED_PROXY_IPS` (platform/config/env.ts).
 */

/**
 * Loopback, RFC1918/ULA private space and link-local. An internal proxy in
 * a container setup sits on one of these; a client on
 * the public internet never does.
 */
export const DEFAULT_TRUSTED_PROXY_IPS = [
  '127.0.0.0/8',
  '::1/128',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
  'fc00::/7',
  'fe80::/10',
]

export interface TrustedProxies {
  /** True if `address` (a normalized IP) is one of the configured proxies. */
  check(address: string): boolean
}

/**
 * Builds the trusted-proxy matcher from single addresses and/or CIDR
 * ranges. Throws on a malformed entry so a typo fails at startup rather
 * than silently widening or narrowing who gets believed.
 */
export function createTrustedProxies(entries: string[]): TrustedProxies {
  const blockList = new BlockList()

  for (const raw of entries) {
    const entry = raw.trim()
    if (entry.length === 0) {
      continue
    }

    const slash = entry.indexOf('/')
    if (slash === -1) {
      const address = normalizeIp(entry)
      if (address === null) {
        throw new Error(`Invalid trusted proxy address: ${entry}`)
      }
      blockList.addAddress(address, isIPv4(address) ? 'ipv4' : 'ipv6')
      continue
    }

    const address = normalizeIp(entry.slice(0, slash))
    const prefix = Number(entry.slice(slash + 1))
    if (address === null || !Number.isInteger(prefix) || prefix < 0) {
      throw new Error(`Invalid trusted proxy CIDR: ${entry}`)
    }
    const type = isIPv4(address) ? 'ipv4' : 'ipv6'
    if (prefix > (type === 'ipv4' ? 32 : 128)) {
      throw new Error(`Invalid trusted proxy CIDR: ${entry}`)
    }
    blockList.addSubnet(address, prefix, type)
  }

  return {
    check(address: string): boolean {
      return blockList.check(address, isIPv4(address) ? 'ipv4' : 'ipv6')
    },
  }
}

/**
 * Reduces an address to a plain, comparable IP, or `null` if it is not one.
 *
 * The IPv4-mapped form matters in practice, not just in theory: a Node
 * server listening on a dual-stack socket reports a v4 peer as
 * `::ffff:127.0.0.1`, which would miss every IPv4 entry in the trusted set
 * — including the loopback default this function exists to make work.
 */
export function normalizeIp(value: string): string | null {
  let candidate = value.trim()

  // `[2001:db8::1]:443` — the bracketed form used when a port is attached.
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(candidate)
  if (bracketed?.[1]) {
    candidate = bracketed[1]
  } else if (isIP(candidate) === 0) {
    // `203.0.113.7:443` — X-Forwarded-For entries may carry a port.
    const withPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(candidate)
    if (withPort?.[1]) {
      candidate = withPort[1]
    }
  }

  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(candidate)
  if (mapped?.[1]) {
    candidate = mapped[1]
  }

  return isIP(candidate) === 0 ? null : candidate
}

/**
 * The address of the peer that actually opened the connection — the only
 * part of a request a client cannot forge.
 *
 * `getConnInfo` reads Node's raw req/res off the Hono context, which isn't
 * present for a request dispatched via `app.request()` (Hono's in-memory
 * testing helper, no real socket) — never let IP extraction itself take
 * the whole request down.
 */
function readPeerAddress(c: Context): string | null {
  try {
    const address = getConnInfo(c).remote.address
    return address === undefined ? null : normalizeIp(address)
  } catch {
    return null
  }
}

export function getClientIp(c: Context, trustedProxies: TrustedProxies): string {
  const peer = readPeerAddress(c)
  if (peer === null) {
    // No socket to fall back on (the test helper, or an adapter that
    // exposes none). A shared bucket is the conservative answer; believing
    // a header here would be believing it from an unknown peer.
    return 'unknown'
  }

  if (!trustedProxies.check(peer)) {
    return peer
  }

  const forwardedFor = c.req.header('x-forwarded-for')
  if (forwardedFor) {
    // Walk right to left and take the first entry that is not itself a
    // trusted proxy. The leftmost entry is the conventional "original
    // client", but it is also the one a client can prepend at will — only
    // the entries our own trusted hops appended can be relied on.
    const hops = forwardedFor.split(',')
    for (let i = hops.length - 1; i >= 0; i--) {
      const hop = normalizeIp(hops[i] ?? '')
      if (hop === null) {
        // A malformed entry means the chain past this point was not
        // written by a proxy we trust — stop rather than reach further.
        break
      }
      if (!trustedProxies.check(hop)) {
        return hop
      }
    }
  }

  const realIp = c.req.header('x-real-ip')
  if (realIp) {
    const address = normalizeIp(realIp)
    if (address !== null) {
      return address
    }
  }

  return peer
}

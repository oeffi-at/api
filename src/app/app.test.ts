// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import pino from 'pino'
import { describe, expect, it } from 'vitest'
import type { Kysely } from 'kysely'

import type { DB } from '../platform/database/types.js'
import { createApp } from './app.js'

/**
 * Regression cover: `ALLOWED_ORIGINS`'s default
 * only listed the Unicode form of the IDN domain
 * (`https://wien.öffi.at`), but real browsers always serialize a
 * non-ASCII hostname as Punycode in the `Origin` header
 * (`https://wien.xn--ffi-rna.at`), never as Unicode. Hono's cors()
 * middleware does an exact string match on that header, so every real
 * browser request was silently blocked client-side while curl/local
 * testing (which never sends a matching cross-origin Origin header the
 * same way) never surfaced it — see app.ts's DEFAULT_ALLOWED_ORIGINS doc.
 *
 * Uses an OPTIONS preflight so no real database is needed: Hono's cors()
 * middleware answers OPTIONS requests itself, before any route handler or
 * `next()` runs (see node_modules/hono/dist/middleware/cors/index.js) —
 * `db` is cast, never actually touched.
 */
describe('CORS', () => {
  const app = createApp({
    db: {} as Kysely<DB>,
    logger: pino({ level: 'silent' }),
  })

  it('allows the Punycode form of the IDN frontend domain by default', async () => {
    const res = await app.request('/v1/disruptions', {
      method: 'OPTIONS',
      headers: { Origin: 'https://wien.xn--ffi-rna.at' },
    })

    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://wien.xn--ffi-rna.at')
  })

  it('still allows the Unicode form (manual/documented configuration)', async () => {
    const res = await app.request('/v1/disruptions', {
      method: 'OPTIONS',
      headers: { Origin: 'https://wien.öffi.at' },
    })

    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://wien.öffi.at')
  })

  it('rejects an unrelated origin', async () => {
    const res = await app.request('/v1/disruptions', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    })

    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull()
  })
})

/**
 * After the move to `öffi.at/<stadt>` the frontend runs on the apex domain,
 * while embeds on other people's sites keep loading from `wien.öffi.at`.
 * `ALLOWED_ORIGINS` then lists both; the path (`/wien`) is never part of an
 * Origin header.
 */
describe('CORS with the apex domain configured (ALLOWED_ORIGINS after the move)', () => {
  const app = createApp({
    db: {} as Kysely<DB>,
    logger: pino({ level: 'silent' }),
    allowedOrigins: [
      'https://öffi.at',
      'https://xn--ffi-rna.at',
      'https://wien.öffi.at',
      'https://wien.xn--ffi-rna.at',
    ],
  })

  it.each(['https://xn--ffi-rna.at', 'https://wien.xn--ffi-rna.at'])(
    'allows %s',
    async (origin) => {
      const res = await app.request('/v1/disruptions', {
        method: 'OPTIONS',
        headers: { Origin: origin },
      })

      expect(res.headers.get('Access-Control-Allow-Origin')).toBe(origin)
    },
  )

  it('still rejects other subdomains and unrelated origins', async () => {
    for (const origin of ['https://www.xn--ffi-rna.at', 'https://evil.example']) {
      const res = await app.request('/v1/disruptions', {
        method: 'OPTIONS',
        headers: { Origin: origin },
      })

      expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull()
    }
  })
})

describe('security headers', () => {
  const app = createApp({
    db: {} as Kysely<DB>,
    logger: pino({ level: 'silent' }),
  })

  it('are set on every response, including 404 and CORS preflights', async () => {
    for (const res of [
      await app.request('/v1/does-not-exist'),
      await app.request('/v1/disruptions', {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://wien.xn--ffi-rna.at',
          'Access-Control-Request-Method': 'GET',
        },
      }),
    ]) {
      expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000')
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
      expect(res.headers.get('x-frame-options')).toBe('DENY')
      expect(res.headers.get('referrer-policy')).toBe('no-referrer')
      expect(res.headers.get('content-security-policy')).toBe(
        "default-src 'none'; frame-ancestors 'none'",
      )
    }
  })
})

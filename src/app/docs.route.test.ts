// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from 'node:fs'

import type { Kysely } from 'kysely'
import pino from 'pino'
import { describe, expect, it } from 'vitest'

import type { DB } from '../platform/database/types.js'
import { createApp } from './app.js'

const deps = { db: {} as Kysely<DB>, logger: pino({ level: 'silent' }) }
const PATHS = [
  '/docs',
  '/docs/',
  '/docs/init.js',
  '/docs/swagger-ui.css',
  '/docs/swagger-ui-bundle.js',
  '/openapi.json',
]

describe('Swagger UI (API_DOCS_ENABLED)', () => {
  it('is absent by default', async () => {
    const app = createApp(deps)
    for (const path of PATHS) {
      expect((await app.request(path)).status, path).toBe(404)
    }
  })

  const app = createApp({ ...deps, docsEnabled: true })

  it('serves the page and every asset it references', async () => {
    for (const path of PATHS) {
      expect((await app.request(path)).status, path).toBe(200)
    }
    const html = await (await app.request('/docs')).text()
    const refs = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1]!)
    expect(refs).toHaveLength(3)
    for (const ref of refs) expect(PATHS).toContain(ref)
    // Nichts von fremden Servern.
    expect(html).not.toMatch(/https?:\/\//)
  })

  it('serves exactly the committed contract', async () => {
    const committed: unknown = JSON.parse(
      readFileSync(new URL('../../openapi/openapi.json', import.meta.url), 'utf-8'),
    )
    expect(await (await app.request('/openapi.json')).json()).toEqual(committed)
  })

  it('relaxes the CSP only for the docs and keeps the other security headers', async () => {
    const page = await app.request('/docs')
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self';")
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(page.headers.get('x-frame-options')).toBe('DENY')

    for (const path of ['/openapi.json', '/v1/does-not-exist']) {
      expect((await app.request(path)).headers.get('content-security-policy'), path).toBe(
        "default-src 'none'; frame-ancestors 'none'",
      )
    }
  })
})

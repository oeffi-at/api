// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Kysely, PostgresDialect } from 'kysely'
import { Pool } from 'pg'

import { buildOpenApiDocument } from '../../api/v1/openapi-document.js'
import { createV1Router } from '../../api/v1/router.js'
import { createNoopCache } from '../cache/noop-cache.js'
import { DEFAULT_CACHE_TTLS } from '../cache/cache-ttls.js'
import type { DB } from '../database/types.js'
import { DEFAULT_TRUSTED_PROXY_IPS, createTrustedProxies } from '../security/client-ip.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const outputPath = path.join(__dirname, '..', '..', '..', 'openapi', 'openapi.json')

function buildDocument(): Record<string, unknown> {
  // Doc generation only introspects registered route metadata — no query is
  // ever executed against this Kysely instance (pg's Pool connects lazily
  // on first query), so a pool with no real credentials is safe here.
  const db = new Kysely<DB>({ dialect: new PostgresDialect({ pool: new Pool() }) })
  // Only used to register the media/context routes' path/schema metadata —
  // no file is ever read and no query ever executed during doc generation,
  // so placeholder values are safe here.
  const router = createV1Router(db, {
    weather: { stationId: '11035', hotThresholdCelsius: 30.0 },
    monitorRealtime: {
      baseUrl: 'https://www.wienerlinien.at/ogd_realtime/monitor',
      connectTimeoutMs: 5_000,
      totalTimeoutMs: 15_000,
      maxBytes: 5 * 1024 * 1024,
    },
    routing: {
      baseUrl: 'https://www.wienerlinien.at/ogd_routing/XML_TRIP_REQUEST2',
      connectTimeoutMs: 5_000,
      totalTimeoutMs: 15_000,
      maxBytes: 5 * 1024 * 1024,
    },
    trustedProxies: createTrustedProxies(DEFAULT_TRUSTED_PROXY_IPS),
    // Kein Cache bei der Dokumentgenerierung — es wird ohnehin kein
    // Handler ausgeführt, nur Routen-Metadaten eingesammelt.
    cache: createNoopCache(),
    cacheTtls: DEFAULT_CACHE_TTLS,
    // Route metadata/shape is identical regardless of which providers are
    // hidden at runtime — nothing here depends on this value.
    routingEnabled: false,
    disabledProviders: [],
    // Only used to build links at request time — never during doc generation.
    feeds: { siteUrl: 'https://wien.xn--ffi-rna.at' },
  })

  return buildOpenApiDocument(router)
}

/**
 * `pnpm openapi:generate` writes openapi/openapi.json; `pnpm openapi:generate
 * --check` (aliased as `pnpm openapi:check`) fails if the committed file is
 * stale — wired into CI to satisfy "OpenAPI muss ... im CI geprüft werden."
 */
async function main(): Promise<void> {
  const check = process.argv.includes('--check')
  const document = buildDocument()
  const serialized = `${JSON.stringify(document, null, 2)}\n`

  if (check) {
    const existing = await readFile(outputPath, 'utf-8').catch(() => null)
    if (existing !== serialized) {
      console.error('openapi/openapi.json is out of date. Run "pnpm openapi:generate" and commit the result.')
      process.exitCode = 1
      return
    }
    console.log('openapi/openapi.json is up to date.')
    return
  }

  await writeFile(outputPath, serialized, 'utf-8')
  console.log(`Wrote ${outputPath}`)
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

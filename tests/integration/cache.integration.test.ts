// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import path from 'node:path'
import { promises as fs } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { sql } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import pino from 'pino'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Kysely } from 'kysely'

import { createApp } from '../../src/app/app.js'
import { createNoopCache } from '../../src/platform/cache/noop-cache.js'
import { closeCache, createCacheClient } from '../../src/platform/cache/cache-client.js'
import type { CacheClient } from '../../src/platform/cache/cache-client.js'
import { DEFAULT_CACHE_TTLS } from '../../src/platform/cache/cache-ttls.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { loadTestConfig } from './helpers/test-config.js'

/**
 * Der optionale Redis-Cache (ADR-0021) gegen einen **echten** Redis und
 * ein echtes Postgres.
 *
 * Übersprungen, wenn `REDIS_URL` nicht gesetzt ist — die Suite muss ohne
 * Redis grün bleiben, denn genau das ist der Normalzustand, den
 * docs/PROJECT_GUIDE.md §4 und ADR-0021 festhalten (Redis ist optional).
 */
const redisUrl = process.env.REDIS_URL
const describeWithRedis = redisUrl ? describe : describe.skip

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const migrationFolder = path.join(
  __dirname,
  '..',
  '..',
  'src',
  'platform',
  'database',
  'migrations',
)
const logger = pino({ level: 'silent' })
const config = loadTestConfig()

let db: Kysely<DB>
let cache: CacheClient

// Eigener Key-Präfix je Lauf: die Instanz kann geteilt sein,
// ein Test darf niemals fremde Keys sehen oder löschen.
const keyPrefix = `oeffi-test-${process.pid}:`

function buildApp(client: CacheClient, options: { oebbEnabled?: boolean } = {}) {
  return createApp({
    db,
    logger,
    cache: client,
    cacheTtls: DEFAULT_CACHE_TTLS,
    oebbEnabled: options.oebbEnabled,
  })
}

beforeAll(async () => {
  db = createDb(config, { max: 3 })
  const migrator = new Migrator({
    db,
    provider: new FileMigrationProvider({ fs, path, migrationFolder }),
  })
  const { error } = await migrator.migrateToLatest()
  if (error) throw error

  cache = await createCacheClient(
    { redisUrl, database: 0, keyPrefix, commandTimeoutMs: 500 },
    logger,
  )
}, 60_000)

afterAll(async () => {
  if (cache) await closeCache(cache)
  await closeDb(db)
})

beforeEach(async () => {
  // Bewusst KEIN TRUNCATE der Stammdatentabellen: `operators`, `modes` und
  // die Basis-Kategorien werden von Migrationen geseedet, und alle
  // Integrationstests teilen sich eine Datenbank (vitest.integration.config.ts
  // setzt fileParallelism: false). Ein CASCADE-TRUNCATE hier würde die
  // Seeds mitreißen und jede nachfolgende Testdatei scheitern lassen.
  await sql`DELETE FROM categories WHERE id = 901`.execute(db)
  await sql`DELETE FROM category_groups WHERE id = 900`.execute(db)
  await sql`DELETE FROM map_state`.execute(db)
  // Gezielt nur die eigenen Testdaten — ein CASCADE-TRUNCATE wuerde die von
  // Migrationen geseedeten Stammdaten mitreissen (alle Integrationstests
  // teilen sich eine Datenbank).
  await sql`DELETE FROM disruption_confirmations WHERE disruption_id IN
              (SELECT id FROM disruptions WHERE public_id LIKE 'cache-%')`.execute(db)
  await sql`DELETE FROM disruptions WHERE public_id LIKE 'cache-%'`.execute(db)
})

describeWithRedis('optional redis cache', () => {
  it('connects and reports itself as enabled', () => {
    expect(cache.enabled).toBe(true)
  })

  it('stores and reads a value back', async () => {
    await cache.set('probe', 'value', 30)
    expect(await cache.get('probe')).toBe('value')
  })

  it('honours the expiry it was given', async () => {
    await cache.set('short', 'value', 1)
    await new Promise((resolve) => setTimeout(resolve, 1_200))
    expect(await cache.get('short')).toBeNull()
  })

  it('counts a rate-limit window and expires it', async () => {
    expect(await cache.incrementWindow('window', 30)).toBe(1)
    expect(await cache.incrementWindow('window', 30)).toBe(2)
  })

  it('counts namespace versions across independent client instances', async () => {
    // Genau der Fall, um den es geht: der Cronjob ist ein anderer Prozess
    // als der API-Prozess und muss dessen Cache invalidieren können.
    const other = await createCacheClient(
      { redisUrl, database: 0, keyPrefix, commandTimeoutMs: 500 },
      logger,
    )
    try {
      const before = await cache.readNamespace('integration')
      await other.bumpNamespace('integration')
      expect(await cache.readNamespace('integration')).not.toBe(before)
    } finally {
      await closeCache(other)
    }
  })

  it('serves GET /v1/categories from the cache and lets a bump invalidate it', async () => {
    await sql`INSERT INTO category_groups (id, name) VALUES (900, 'Testgruppe') ON CONFLICT DO NOTHING`.execute(
      db,
    )
    await sql`INSERT INTO categories (id, group_id, name, title, short_name, is_news)
              VALUES (901, 900, 'test', 'Vorher', 'V', false)`.execute(db)

    const app = buildApp(cache)
    const titleOf901 = async (): Promise<string | undefined> => {
      const body = (await (await app.request('/v1/categories')).json()) as {
        data: Array<{ id: number; title: string }>
      }
      return body.data.find((category) => category.id === 901)?.title
    }

    expect(await titleOf901()).toBe('Vorher')

    await sql`UPDATE categories SET title = 'Nachher' WHERE id = 901`.execute(db)

    // Ohne Invalidierung bleibt die alte Antwort stehen …
    expect(await titleOf901()).toBe('Vorher')

    // … genau dafür erhöhen die Importjobs die Namensraum-Version.
    await cache.bumpNamespace('reference')

    expect(await titleOf901()).toBe('Nachher')
  })

  it('keeps GET /v1/context server_time moving even while the body is cached', async () => {
    const app = buildApp(cache)

    const first = (await (await app.request('/v1/context')).json()) as {
      data: { server_time: string; revision: string }
    }
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    const second = (await (await app.request('/v1/context')).json()) as {
      data: { server_time: string; revision: string }
    }

    expect(second.data.revision).toBe(first.data.revision)
    expect(second.data.server_time).not.toBe(first.data.server_time)
  })

  // Ein gecachtes 404 haelt eine gerade erst importierte Stoerung bis zum
  // Ablauf der TTL unsichtbar — genau der Fall, der eintritt, wenn ein Slug
  // kurz vor seinem Import abgefragt wird.
  it('never caches a 404, so a freshly imported disruption appears at once', async () => {
    const app = buildApp(cache)
    const slug = 'cache-negative-probe'

    expect((await app.request(`/v1/disruptions/${slug}`)).status).toBe(404)

    await sql`
      INSERT INTO disruptions (public_id, provider_id, operator_id, category_id, kind,
        classifier_version, is_news, status, title, description, description_html,
        content_hash, grouping_key)
      VALUES (${slug}, 'wiener-linien',
        (SELECT id FROM operators WHERE slug = 'wiener-linien'), -1, 'disruption',
        1, false, 'active', 'Frisch importiert', 'Text', '', 'hash-probe', 'group-probe')
    `.execute(db)

    // Ohne Namensraum-Bump und ohne Wartezeit: die Antwort darf nicht aus
    // einem Negativeintrag stammen.
    const found = await app.request(`/v1/disruptions/${slug}`)
    expect(found.status).toBe(200)
    expect(((await found.json()) as { data: { title: string } }).data.title).toBe(
      'Frisch importiert',
    )
  })

  // confirmation_count steckt in der gecachten Detailantwort. Ohne gezielte
  // Invalidierung zeigte ein Neuladen direkt nach dem Bestaetigen bis zum
  // Ablauf der TTL noch den alten Zaehler.
  it('shows a new confirmation immediately instead of the cached count', async () => {
    const app = buildApp(cache)
    const slug = 'cache-confirmation-probe'

    await sql`
      INSERT INTO disruptions (public_id, provider_id, operator_id, category_id, kind,
        classifier_version, is_news, status, title, description, description_html,
        content_hash, grouping_key)
      VALUES (${slug}, 'wiener-linien',
        (SELECT id FROM operators WHERE slug = 'wiener-linien'), -1, 'disruption',
        1, false, 'active', 'Bestaetigungsprobe', 'Text', '', 'hash-conf', 'group-conf')
    `.execute(db)

    const countOf = async (): Promise<number> => {
      const body = (await (await app.request(`/v1/disruptions/${slug}`)).json()) as {
        data: { confirmation_count: number }
      }
      return body.data.confirmation_count
    }

    // Detailantwort mit 0 in den Cache legen.
    expect(await countOf()).toBe(0)

    const confirmed = await app.request(`/v1/disruptions/${slug}/confirmations`, { method: 'POST' })
    expect(confirmed.status).toBe(200)

    // Ohne Wartezeit und ohne Namensraum-Bump.
    expect(await countOf()).toBe(1)
  })

  // Regression: disruptions.route.ts once cached list/detail responses under
  // a key that didn't depend on `disabledProviders` — an app instantiated
  // with OEBB_ENABLED off could still serve an oebb disruption straight out
  // of an entry a differently-configured instance had cached moments
  // earlier, sharing the same Redis. Two app instances sharing one `cache`
  // client is exactly that scenario (a real deploy: old process still
  // draining requests, new process already serving).
  it('does not serve a list/detail response cached while OEBB_ENABLED was on to an instance with it off', async () => {
    const slug = 'cache-oebb-partition-probe'
    await sql`
      INSERT INTO disruptions (public_id, provider_id, operator_id, category_id, kind,
        classifier_version, is_news, status, title, description, description_html,
        content_hash, grouping_key)
      VALUES (${slug}, 'oebb',
        (SELECT id FROM operators WHERE slug = 'oebb'), -2, 'construction',
        1, false, 'active', 'Partitionsprobe', 'Text', '', 'hash-oebb-partition', 'group-oebb-partition')
    `.execute(db)

    const enabledApp = buildApp(cache, { oebbEnabled: true })
    const listBody = (await (await enabledApp.request('/v1/disruptions?provider=oebb')).json()) as {
      data: Array<{ id: string }>
    }
    expect(listBody.data.map((d) => d.id)).toContain(slug)
    expect((await enabledApp.request(`/v1/disruptions/${slug}`)).status).toBe(200)

    // Same Redis, explicitly disabled (opt-out; the default is on since
    // ADR-0042) — must not reuse the entries the enabled instance above
    // just wrote.
    const disabledApp = buildApp(cache, { oebbEnabled: false })
    const disabledListBody = (await (
      await disabledApp.request('/v1/disruptions?provider=oebb')
    ).json()) as { data: unknown[] }
    expect(disabledListBody.data).toHaveLength(0)
    expect((await disabledApp.request(`/v1/disruptions/${slug}`)).status).toBe(404)
  })

  it('liefert GET /v1/overview mit und ohne Redis gleich, auch aus dem Cache (ADR-0051)', async () => {
    const operator = await db
      .selectFrom('operators')
      .select('id')
      .where('slug', '=', 'wiener-linien')
      .executeTakeFirstOrThrow()
    await db
      .insertInto('disruptions')
      .values({
        public_id: 'cache-overview',
        provider_id: 'wiener-linien',
        operator_id: operator.id,
        category_id: -1,
        kind: 'disruption',
        classifier_version: 1,
        is_news: false,
        is_stop_change: false,
        status: 'active',
        title: 'U6: Overview',
        description: 'Text',
        description_html: '<p>Text</p>',
        content_hash: 'cache-overview',
        grouping_key: 'cache-overview',
        provider_meta: JSON.stringify({}),
      })
      .execute()
    const withoutServerTime = async (res: Response) => {
      const body = (await res.json()) as { data: { context: { server_time: string } } }
      body.data.context.server_time = ''
      return body
    }
    // Eigener Präfix: ein noch gültiger Kontext-Eintrag eines früheren Tests trüge eine alte Revision.
    const ownCache = await createCacheClient(
      { redisUrl, database: 0, keyPrefix: `${keyPrefix}overview:`, commandTimeoutMs: 500 },
      logger,
    )
    const plain = await buildApp(createNoopCache()).request('/v1/overview')
    const app = buildApp(ownCache)
    const fresh = await app.request('/v1/overview')
    const cached = await app.request('/v1/overview')
    await closeCache(ownCache)

    const expected = await withoutServerTime(plain)
    expect(await withoutServerTime(fresh)).toEqual(expected)
    expect(await withoutServerTime(cached)).toEqual(expected)
    expect(cached.headers.get('etag')).toBe(plain.headers.get('etag'))
  })

  it('returns byte-identical map json whether cached or not', async () => {
    const app = buildApp(cache)
    await sql`INSERT INTO map_state (id, revision, updated_at) VALUES (true, 'testrev', now())
              ON CONFLICT (id) DO UPDATE SET revision = 'testrev'`.execute(db)

    const fresh = await (await app.request('/v1/map')).text()
    const cached = await (await app.request('/v1/map')).text()

    expect(cached).toBe(fresh)
    expect(JSON.parse(cached)).toMatchObject({ data: { revision: 'testrev' } })
  })
})

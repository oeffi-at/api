// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { sql } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import pino from 'pino'

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { validateDisruptionsFeed } from '../../src/modules/disruptions/domain/feed-validator.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { mapDisruptionsFeed } from '../../src/providers/wiener-linien/mapping.js'
import { WienerLinienDisruptionProvider } from '../../src/providers/wiener-linien/wl-client.js'
import { runWienerLinienImportJob } from '../../src/jobs/run-wiener-linien-import.js'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch.js'
import { loadTestConfig } from './helpers/test-config.js'
import type { Kysely } from 'kysely'
import { buildDisruptionsFeed } from './helpers/wl-feed-fixtures.js'
import {
  findDisruptions,
  formatInspection,
  inspectDisruption,
} from '../../src/platform/database/cli/oeffi-cli/inspect.js'
import { formatStatus, loadStatus } from '../../src/platform/database/cli/oeffi-cli/status.js'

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

function runImport(feed: unknown) {
  return runWienerLinienImportJob({
    db,
    logger,
    provider: new WienerLinienDisruptionProvider(
      {
        disruptionsFeedUrl: config.WL_DISRUPTIONS_FEED_URL,
        newsFeedUrl: config.WL_NEWS_FEED_URL,
        connectTimeoutMs: config.HTTP_CONNECT_TIMEOUT_MS,
        totalTimeoutMs: config.HTTP_TOTAL_TIMEOUT_MS,
        maxBytes: config.HTTP_MAX_RESPONSE_BYTES,
      },
      fakeFetch({ [config.WL_DISRUPTIONS_FEED_URL]: jsonResponse(feed) }),
    ),
    source: 'wl_traffic',
    providerId: 'wiener-linien',
    operatorSlug: 'wiener-linien',
    categoryScope: 'traffic',
    validate: validateDisruptionsFeed,
    map: mapDisruptionsFeed,
    importRunRetentionDays: config.IMPORT_RUN_RETENTION_DAYS,
    sanitizeMediaUrlPrefix: config.MEDIA_URL_PREFIX,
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
})

afterAll(async () => {
  await closeDb(db)
})

beforeEach(async () => {
  await sql`TRUNCATE TABLE campaign_titles, incidents, disruption_media, disruption_versions, disruption_impacts, external_references, disruptions, disruption_redirects, lines, import_runs, source_status, editorial_notices RESTART IDENTITY CASCADE`.execute(
    db,
  )
})

describe('oeffi-cli: Status und Störung untersuchen', () => {
  it('zeigt den letzten Importlauf und die aktiven Störungen', async () => {
    await runImport(
      buildDisruptionsFeed([{ name: 'abc-1', title: 'U6: Betriebsstörung', relatedLines: ['U6'] }]),
    )
    const now = new Date()
    const status = await loadStatus(db, {
      now,
      appVersion: 'test',
      envFile: null,
      redisConfigured: false,
    })
    expect(status.lastRuns.map((r) => [r.source, r.status, r.created])).toEqual([
      ['wl_traffic', 'success', 1],
    ])
    expect(status.activeByProvider).toEqual([{ providerId: 'wiener-linien', count: 1 }])
    const text = formatStatus(status)
    expect(text).toContain('Konfiguration: nur Umgebungsvariablen · Redis: nein')
    expect(text).toContain('Aktive Störungen: wiener-linien 1')
  })

  it('findet eine Störung über ID, Code und Titelwörter und zeigt Versionen und Quell-IDs', async () => {
    await runImport(
      buildDisruptionsFeed([
        { name: 'abc-1', title: 'U6: Betriebsstörung', description: 'Erste', relatedLines: ['U6'] },
      ]),
    )
    await runImport(
      buildDisruptionsFeed([
        {
          name: 'abc-1',
          title: 'U6: Betriebsstörung',
          description: 'Zweite',
          relatedLines: ['U6'],
        },
      ]),
    )
    const { id, public_id } = await db
      .selectFrom('disruptions')
      .select(['id', 'public_id'])
      .executeTakeFirstOrThrow()

    expect((await findDisruptions(db, public_id)).map((c) => c.id)).toEqual([Number(id)])
    expect((await findDisruptions(db, public_id.slice(-5))).map((c) => c.id)).toEqual([Number(id)])
    expect((await findDisruptions(db, 'u6 betriebs')).map((c) => c.id)).toEqual([Number(id)])
    expect(await findDisruptions(db, 'gibt es nicht')).toEqual([])
    // Platzhalter im Suchtext sind wörtlich gemeint.
    expect(await findDisruptions(db, '%')).toEqual([])

    const inspection = await inspectDisruption(db, Number(id))
    expect(inspection.lines).toEqual(['U6'])
    expect(inspection.versions.map((v) => v.versionNo)).toEqual([2, 1])
    expect(inspection.references.map((r) => r.externalId)).toEqual(['abc-1'])
    const text = formatInspection(inspection)
    expect(text).toContain(`${public_id} (id ${id}) · wiener-linien`)
    expect(text).toContain('abc-1 · im Feed')
    expect(text).toContain('Kein Vorfall.')
  })
})

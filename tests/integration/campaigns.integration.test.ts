// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { sql } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import pino from 'pino'

import { createApp } from '../../src/app/app.js'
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
  findDisruptionByPublicId,
  listDisruptions,
} from '../../src/modules/disruptions/disruptions-read-repository.js'
import { getDisruptionStats } from '../../src/modules/disruptions/disruption-stats-repository.js'
import {
  campaignDisruptionIds,
  listCampaigns,
  markCampaign,
  planCampaign,
  unmarkCampaign,
} from '../../src/modules/disruptions/campaign-repository.js'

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
  await sql`TRUNCATE TABLE campaign_titles, incidents, disruption_media, disruption_versions, disruption_impacts, external_references, disruptions, disruption_redirects, lines, import_runs, source_status, monitor_platforms, monitor_stations RESTART IDENTITY CASCADE`.execute(
    db,
  )
})

/** ADR-0050: texts marked by hand as a campaign. Live case 2026-11-25. */
describe('campaign texts', () => {
  const campaign = (name: string, title: string) => ({
    name,
    title,
    description: 'Gemeinsam gegen Gewalt an Frauen',
    categoryId: 3,
    startAt: new Date('2026-11-25T04:00:00Z'),
    relatedLines: [] as string[],
  })

  it('marks every disruption with the text, matches decorated spellings, and can be undone', async () => {
    await runImport(
      buildDisruptionsFeed([
        campaign('R4010-120', 'Kein Platz für\nGewalt'),
        { ...campaign('R4020-121', 'Kein Platz für ---- Gewalt ----'), description: 'anders' },
        {
          name: 'I20261125-0001',
          title: 'U1: Verspätungen',
          startAt: new Date('2026-11-25T05:00:00Z'),
        },
      ]),
    )
    const all = await listDisruptions(db, { status: 'all', page: 1, perPage: 50 })
    expect(all.items.every((i) => !i.isCampaign)).toBe(true)
    const target = all.items.find((i) => i.title === 'Kein Platz für\nGewalt')!

    const plan = await planCampaign(db, target.id)
    expect(plan.titleKey).toBe('kein platz für gewalt')
    expect(plan.matching).toHaveLength(2)
    expect(plan.alreadyMarked).toBe(false)

    await markCampaign(db, plan)
    await markCampaign(db, plan) // idempotent
    const marked = await listDisruptions(db, { status: 'all', page: 1, perPage: 50 })
    expect(marked.items.map((i) => [i.title.replace(/\s+/g, ' '), i.isCampaign]).sort()).toEqual([
      ['Kein Platz für ---- Gewalt ----', true],
      ['Kein Platz für Gewalt', true],
      ['U1: Verspätungen', false],
    ])
    expect((await findDisruptionByPublicId(db, target.id))!.isCampaign).toBe(true)
    expect((await listCampaigns(db)).map((c) => c.title)).toEqual(['Kein Platz für Gewalt'])

    await unmarkCampaign(db, await planCampaign(db, target.id))
    expect((await findDisruptionByPublicId(db, target.id))!.isCampaign).toBe(false)
  })

  it('leaves marked campaigns out of the statistics (Nachtrag 2026-12-05)', async () => {
    await runImport(
      buildDisruptionsFeed([
        campaign('R4010-120', 'Kein Platz für\nGewalt'),
        {
          name: 'I20261125-0001',
          title: 'U1: Verspätungen',
          startAt: new Date('2026-11-25T05:00:00Z'),
        },
      ]),
    )
    const window = {
      from: new Date('2026-11-24T00:00:00Z'),
      to: new Date('2026-11-27T00:00:00Z'),
      interval: 'day' as const,
      topLines: 10,
      now: new Date('2026-11-25T12:00:00Z'),
    }
    const before = await getDisruptionStats(db, window)
    const target = (await listDisruptions(db, { status: 'all', page: 1, perPage: 50 })).items.find(
      (i) => i.title.startsWith('Kein Platz'),
    )!
    await markCampaign(db, await planCampaign(db, target.id))
    expect(await campaignDisruptionIds(db)).toHaveLength(1)
    const after = await getDisruptionStats(db, window)
    expect(after.total).toBe(before.total - 1)
  })

  it('leaves marked campaigns out of the RSS feed (Nachtrag 2026-12-05)', async () => {
    await runImport(
      buildDisruptionsFeed([
        campaign('R4010-120', 'Kein Platz für\nGewalt'),
        {
          name: 'I20261125-0001',
          title: 'U1: Verspätungen',
          startAt: new Date('2026-11-25T05:00:00Z'),
        },
      ]),
    )
    const feed = async () =>
      (await createApp({ db, logger }).request('/v1/feeds/disruptions.rss')).text()
    expect(await feed()).toContain('Kein Platz')
    const target = (await listDisruptions(db, { status: 'all', page: 1, perPage: 50 })).items.find(
      (i) => i.title.startsWith('Kein Platz'),
    )!
    await markCampaign(db, await planCampaign(db, target.id))
    const after = await feed()
    expect(after).not.toContain('Kein Platz')
    expect(after).toContain('U1: Verspätungen')
  })

  it('refuses an unknown id', async () => {
    await expect(planCampaign(db, 'gibt-es-nicht')).rejects.toThrow('Keine Störung')
  })
})

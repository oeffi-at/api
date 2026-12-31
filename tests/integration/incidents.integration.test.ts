// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { sql } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import pino from 'pino'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { validateDisruptionsFeed } from '../../src/modules/disruptions/domain/feed-validator.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { mapDisruptionsFeed } from '../../src/providers/wiener-linien/mapping.js'
import { WienerLinienDisruptionProvider } from '../../src/providers/wiener-linien/wl-client.js'
import { runWienerLinienImportJob } from '../../src/jobs/run-wiener-linien-import.js'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch.js'
import { loadTestConfig } from './helpers/test-config.js'
import type { DisruptionEntrySpec } from './helpers/wl-feed-fixtures.js'
import type { Kysely } from 'kysely'
import { buildDisruptionsFeed } from './helpers/wl-feed-fixtures.js'
import { NEWS_SCOPE_CATEGORY_IDS } from '../../src/modules/disruptions/disruptions-repository.js'
import { assignIncidents } from '../../src/modules/disruptions/incident-repository.js'
import {
  findDisruptionByPublicId,
  listDisruptions,
} from '../../src/modules/disruptions/disruptions-read-repository.js'
import { getDisruptionStats } from '../../src/modules/disruptions/disruption-stats-repository.js'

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
  await sql`TRUNCATE TABLE incidents, disruption_media, disruption_versions, disruption_impacts, external_references, disruptions, disruption_redirects, lines, import_runs, source_status, monitor_platforms, monitor_stations RESTART IDENTITY CASCADE`.execute(
    db,
  )
})

afterEach(() => {
  vi.useRealTimers()
})

/**
 * Incidents (ADR-0047), with the live cases of the doc "Vorfälle mit
 * mehreren Phasen" (20.11.2026, times UTC).
 */
const START = new Date('2026-11-20T16:23:00Z')
const LATER = new Date('2026-11-20T19:00:00Z')
const JOINT: DisruptionEntrySpec = {
  name: 'I20261120-0040',
  title: '25, 26: Polizeieinsatz',
  description:
    'Linie 25: Fahrtbehinderung in Richtung Aspern. Linie 26: Fahrtbehinderung in Richtung Kagran U. Grund: Polizeieinsatz.',
  categoryId: 2,
  startAt: START,
  resumeAt: new Date('2026-11-20T16:45:00Z'),
  relatedLines: ['25', '26'],
}
const PER_LINE_25: DisruptionEntrySpec = {
  name: 'I20261120-0040-F25',
  title: '25: Polizeieinsatz',
  description: 'Linie 25: Nach einer Fahrtbehinderung kommt es zu unterschiedlichen Intervallen.',
  categoryId: 2,
  startAt: START,
  resumeAt: LATER,
  relatedLines: ['25'],
}
const PER_LINE_26: DisruptionEntrySpec = {
  ...PER_LINE_25,
  name: 'I20261120-0040-F26',
  title: '26: Polizeieinsatz',
  description: 'Linie 26: Nach einer Fahrtbehinderung kommt es zu unterschiedlichen Intervallen.',
  relatedLines: ['26'],
}
const STOP_NOTICE: DisruptionEntrySpec = {
  name: 'R25-4711',
  title: 'Fahrtbehinderung\nwegen Polizeieinsatz',
  categoryId: 3,
  startAt: new Date('2026-11-20T16:24:39Z'),
  relatedLines: ['25'],
}
const FAR_FUTURE = new Date('2027-06-01T00:00:00Z')
const OTHERS: DisruptionEntrySpec[] = [
  {
    name: 'other-1',
    title: 'Störung A',
    categoryId: 2,
    startOffsetSeconds: 100_000,
    resumeAt: FAR_FUTURE,
  },
  {
    name: 'other-2',
    title: 'Störung B',
    categoryId: 2,
    startOffsetSeconds: 200_000,
    resumeAt: FAR_FUTURE,
  },
  {
    name: 'other-3',
    title: 'Störung C',
    categoryId: 2,
    startOffsetSeconds: 300_000,
    resumeAt: FAR_FUTURE,
  },
]

async function importAt(iso: string, entries: DisruptionEntrySpec[]) {
  vi.setSystemTime(new Date(iso))
  expect(await runImport(buildDisruptionsFeed(entries))).toBe('success')
}

async function rows() {
  return db
    .selectFrom('disruptions')
    .leftJoin('incidents', 'incidents.id', 'disruptions.incident_id')
    .select([
      'disruptions.public_id as public_id',
      'disruptions.title as title',
      'disruptions.status as status',
      'incidents.public_id as incident',
    ])
    .where('disruptions.title', 'like', '%Polizeieinsatz%')
    .orderBy('disruptions.id')
    .execute()
}

describe('incidents (ADR-0047)', () => {
  it('case 5: joint message and per-line follow-ups share one incident from the first tick', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await importAt('2026-11-20T16:30:02Z', [
      JOINT,
      PER_LINE_25,
      PER_LINE_26,
      STOP_NOTICE,
      ...OTHERS,
    ])

    const all = await rows()
    const joint = all.find((r) => r.title === JOINT.title)!
    expect(all.filter((r) => r.title !== STOP_NOTICE.title).map((r) => r.incident)).toEqual([
      joint.public_id,
      joint.public_id,
      joint.public_id,
    ])
    expect(all.find((r) => r.title === STOP_NOTICE.title)!.incident).toBeNull()

    // The joint message ends; the incident stays and stays active.
    await importAt('2026-11-20T16:35:02Z', [PER_LINE_25, PER_LINE_26, STOP_NOTICE, ...OTHERS])
    await importAt('2026-11-20T16:40:02Z', [PER_LINE_25, PER_LINE_26, STOP_NOTICE, ...OTHERS])
    const after = await rows()
    expect(after.find((r) => r.title === JOINT.title)!.status).toBe('deleted')

    const perLine = after.find((r) => r.title === PER_LINE_26.title)!
    const detail = await findDisruptionByPublicId(db, perLine.public_id)
    expect(detail!.incident).toMatchObject({
      id: joint.public_id,
      title: 'Polizeieinsatz',
      fullTitle: '25, 26: Polizeieinsatz',
      lines: ['25', '26'],
      status: 'active',
      endTime: null,
    })
    expect(detail!.incident!.disruptions.map((m) => [m.title, m.status])).toEqual([
      [JOINT.title, 'deleted'],
      [PER_LINE_25.title, 'active'],
      [PER_LINE_26.title, 'active'],
    ])
    // Fellow members are not repeated under `related`; the stop notice is.
    const relatedTitles = detail!.related!.map((r) => r.title)
    expect(relatedTitles).not.toContain(JOINT.title)
    expect(relatedTitles).not.toContain(PER_LINE_25.title)

    // group=incident: one entry for the incident, the stop notice and the
    // unrelated disruptions as usual.
    const grouped = await listDisruptions(db, {
      status: 'all',
      group: 'incident',
      page: 1,
      perPage: 50,
    })
    const incidentEntries = grouped.items.filter((i) => i.incident !== null)
    expect(incidentEntries).toHaveLength(1)
    expect(incidentEntries[0]!.status).toBe('active')
    expect(grouped.totalItems).toBe(grouped.items.length)
    const plain = await listDisruptions(db, { status: 'all', page: 1, perPage: 50 })
    expect(plain.totalItems).toBe(grouped.totalItems + 2)

    // With a line filter, the member of that line represents the incident.
    const line26 = await db
      .selectFrom('lines')
      .select('id')
      .where('name', '=', '26')
      .executeTakeFirstOrThrow()
    const onlyLine26 = await listDisruptions(db, {
      status: 'all',
      group: 'incident',
      lineIds: [Number(line26.id)],
      page: 1,
      perPage: 50,
    })
    expect(onlyLine26.items.filter((i) => i.incident !== null).map((i) => i.title)).toEqual([
      PER_LINE_26.title,
    ])

    // Statistics count the incident once, and once for each of its lines.
    const stats = await getDisruptionStats(db, {
      from: new Date('2026-11-20T00:00:00Z'),
      to: new Date('2026-11-21T00:00:00Z'),
      interval: 'day',
      topLines: 10,
      now: new Date('2026-11-20T16:40:02Z'),
    })
    expect(stats.total).toBe(2) // incident + stop notice
    expect(stats.topLines.map((t) => [t.line.name, t.count])).toEqual([
      ['25', 2],
      ['26', 1],
    ])
  })

  it('dissolves an incident when its phases are folded into one disruption', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const phase1: DisruptionEntrySpec = {
      name: 'R4711-112',
      title: '12: Verkehrsunfall',
      description: 'Linie 12: Fahrtbehinderung in Richtung Josefstädter Straße U.',
      categoryId: 2,
      startAt: new Date('2026-11-20T16:05:00Z'),
      resumeAt: new Date('2026-11-20T16:18:00Z'),
      relatedLines: ['12'],
    }
    const phase2: DisruptionEntrySpec = {
      ...phase1,
      name: 'R4712-112',
      description:
        'Linie 12: Nach einer Fahrtbehinderung kommt es zu unterschiedlichen Intervallen.',
      resumeAt: LATER,
    }
    await importAt('2026-11-20T16:20:02Z', [phase1, phase2, ...OTHERS])
    const both = await db
      .selectFrom('disruptions')
      .select(['incident_id'])
      .where('title', '=', phase1.title)
      .execute()
    expect(both).toHaveLength(2)
    expect(new Set(both.map((b) => b.incident_id)).size).toBe(1)
    expect(both[0]!.incident_id).not.toBeNull()

    // Phase 1 ends and is folded into phase 2 (Nachtrag zu ADR-0040): one
    // disruption is left, the incident is dissolved.
    await importAt('2026-11-20T16:25:02Z', [phase2, ...OTHERS])
    const left = await db
      .selectFrom('disruptions')
      .select(['incident_id'])
      .where('title', '=', phase1.title)
      .execute()
    expect(left).toEqual([{ incident_id: null }])
    expect(await db.selectFrom('incidents').selectAll().execute()).toEqual([])
  })

  it('assigns the backlog with the CLI and finds nothing new the second time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await importAt('2026-11-20T16:30:02Z', [JOINT, PER_LINE_25, PER_LINE_26, ...OTHERS])
    // Simulate rows imported before ADR-0047.
    await db.updateTable('disruptions').set({ incident_id: null }).execute()
    await db.deleteFrom('incidents').execute()
    vi.useRealTimers()

    const run = () =>
      db.transaction().execute((trx) =>
        assignIncidents(trx, {
          providerId: 'wiener-linien',
          newsCategoryIds: NEWS_SCOPE_CATEGORY_IDS,
          scope: { mode: 'backlog' },
        }),
      )
    const first = await run()
    expect(first).toMatchObject({ created: 1, reassigned: 3, dissolved: 0 })
    expect(first.incidents[0]!.title).toBe('Polizeieinsatz')
    expect(first.incidents[0]!.members.map((m) => m.title)).toEqual([
      JOINT.title,
      PER_LINE_25.title,
      PER_LINE_26.title,
    ])
    expect(await run()).toMatchObject({ created: 0, reassigned: 0, dissolved: 0, incidents: [] })

    // A title fix alone (no member moves) still shows up in the report.
    await db.updateTable('incidents').set({ title: 'Alter Titel' }).execute()
    const retitled = await run()
    expect(retitled).toMatchObject({ created: 0, reassigned: 0, dissolved: 0 })
    expect(retitled.incidents.map((i) => [i.title, i.isNew])).toEqual([['Polizeieinsatz', false]])
  })
})

/**
 * Nachtrag 2026-12-04 zu ADR-0047: WL event numbers link messages the
 * title rule cannot (Bericht „Einzelanalyse 6 Monate“ vom 2026-12-04). Times UTC.
 */
describe('incidents linked by WL event number', () => {
  async function incidentsByTitle(pattern: string) {
    return db
      .selectFrom('disruptions')
      .leftJoin('incidents', 'incidents.id', 'disruptions.incident_id')
      .select([
        'disruptions.title as title',
        'disruptions.status as status',
        'incidents.public_id as incident',
        'incidents.title as incidentTitle',
      ])
      .where('disruptions.title', 'like', pattern)
      .orderBy('disruptions.id')
      .execute()
  }

  it('per-line messages without a joint message share one incident', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = new Date('2026-11-20T15:35:00Z')
    const resumeAt = new Date('2026-11-20T18:00:00Z')
    await importAt('2026-11-20T15:40:02Z', [
      {
        name: 'I20261120-0007-F01',
        title: '1: Demonstration',
        categoryId: 2,
        startAt: start,
        resumeAt,
        relatedLines: ['1'],
      },
      {
        name: 'I20261120-0007-F02',
        title: 'D: Demonstration',
        categoryId: 2,
        startAt: start,
        resumeAt,
        relatedLines: ['D'],
      },
      {
        name: 'I20261120-0007-F03',
        title: '71: Demonstration',
        categoryId: 2,
        startAt: start,
        resumeAt,
        relatedLines: ['71'],
      },
      ...OTHERS,
    ])
    const all = await incidentsByTitle('%Demonstration%')
    expect(all).toHaveLength(3)
    expect(new Set(all.map((r) => r.incident)).size).toBe(1)
    expect(all[0]!.incident).not.toBeNull()
  })

  it('a later message with the same number joins an incident whose first message ended long ago', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const first: DisruptionEntrySpec = {
      name: 'I20261126-0049',
      title: '60: Betriebsstörung',
      categoryId: 2,
      startAt: new Date('2026-11-26T11:00:00Z'),
      resumeAt: FAR_FUTURE,
      relatedLines: ['60'],
    }
    const later: DisruptionEntrySpec = {
      name: 'I20261126-0049-F01',
      title: '52, 10: Betriebsstörung durch einen Kran',
      categoryId: 2,
      startAt: new Date('2026-11-26T13:45:00Z'),
      resumeAt: FAR_FUTURE,
      relatedLines: ['52', '10'],
    }
    await importAt('2026-11-26T11:05:02Z', [first, ...OTHERS])
    await importAt('2026-11-26T11:30:02Z', [...OTHERS])
    await importAt('2026-11-26T11:35:02Z', [...OTHERS])
    expect((await incidentsByTitle('60:%'))[0]!.status).toBe('deleted')

    await importAt('2026-11-26T13:50:02Z', [later, ...OTHERS])
    const all = await incidentsByTitle('%Betriebsstörung%')
    expect(all).toHaveLength(2)
    expect(all[0]!.incident).not.toBeNull()
    expect(all[1]!.incident).toBe(all[0]!.incident)
    // The incident follows the newest wording.
    expect(all[0]!.incidentTitle).toBe('Betriebsstörung durch einen Kran')
  })
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { OpenAPIHono } from '@hono/zod-openapi'
import { sql } from 'kysely'
import type { Kysely } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import { pino } from 'pino'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createErrorHandler } from '../../src/app/error-handler.js'
import { registerTimetableRoute } from '../../src/api/v1/timetable.route.js'
import { runTimetableImportJob } from '../../src/jobs/run-timetable-import.js'
import type { TimetableImportJobParams } from '../../src/jobs/run-timetable-import.js'
import {
  OEBB_PROFILE,
  WIENER_LINIEN_PROFILE,
} from '../../src/modules/timetable/domain/feed-profiles.js'
import { loadLinkTargets } from '../../src/modules/timetable/timetable-repository.js'
import { DEFAULT_CACHE_TTLS } from '../../src/platform/cache/cache-ttls.js'
import { createNoopCache } from '../../src/platform/cache/noop-cache.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import type { SafeDownloadOutcome } from '../../src/platform/http/safe-http-client.js'
import { loadTestConfig } from './helpers/test-config.js'
import { assignStationsToWien } from './helpers/station-regions.js'

/**
 * ADR-0055: timetable import (versions, conditional download, guard, stop
 * links) and GET /v1/stations/{id}/timetable, against the small GTFS
 * fixture in src/providers/gtfs/fixtures (U2 and line 1 at Schottentor,
 * a Badner Bahn trip on Sundays, a 25:10 trip, a holiday on 8 December).
 */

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
const fixtures = path.join(__dirname, '..', '..', 'src', 'providers', 'gtfs', 'fixtures')

const config = loadTestConfig()
const logger = pino({ level: 'silent' })
let db: Kysely<DB>
let tmp: string

function fakeDownload(
  fixture: string | 'not-modified',
  etag = '"v1"',
): TimetableImportJobParams['download'] & { mock: { calls: unknown[][] } } {
  return vi.fn(async (_url: string, filePath: string): Promise<SafeDownloadOutcome> => {
    if (fixture === 'not-modified') return { ok: true, notModified: true, finalUrl: _url }
    await copyFile(path.join(fixtures, fixture), filePath)
    return { ok: true, notModified: false, bytes: 1, finalUrl: _url, etag, lastModified: null }
  })
}

function runImport(
  download: TimetableImportJobParams['download'],
  today = '2026-12-09',
  profile = WIENER_LINIEN_PROFILE,
) {
  return runTimetableImportJob({
    db,
    logger,
    profile,
    urlTemplate: 'https://feeds.example/gtfs.zip',
    today,
    download,
    minTripRatio: 0.8,
    expiryWarningDays: 14,
    importRunRetentionDays: 90,
    tmpDir: tmp,
  })
}

function buildApp() {
  const router = new OpenAPIHono()
  registerTimetableRoute(router, db, { client: createNoopCache(), ttls: DEFAULT_CACHE_TTLS })
  router.onError(createErrorHandler(logger))
  return router
}

interface TimetableBody {
  data: {
    station: unknown
    departures: Array<Record<string, unknown>>
    coverage: Array<Record<string, unknown>>
  }
}

async function timetable(stationId: number, query: string) {
  const res = await buildApp().request(`/v1/stations/${stationId}/timetable?${query}`)
  return { status: res.status, body: (await res.json()) as TimetableBody }
}

beforeAll(async () => {
  db = createDb(config, { max: 3 })
  const migrator = new Migrator({
    db,
    provider: new FileMigrationProvider({ fs, path, migrationFolder }),
  })
  const { error } = await migrator.migrateToLatest()
  if (error) throw error
  tmp = await mkdtemp(path.join(tmpdir(), 'timetable-it-'))
})

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true })
  await closeDb(db)
})

beforeEach(async () => {
  await sql`TRUNCATE TABLE timetable_feeds, timetable_feed_versions, monitor_platforms, monitor_station_legacy_ids, monitor_stations RESTART IDENTITY CASCADE`.execute(
    db,
  )
  await sql`DELETE FROM source_status WHERE source LIKE 'timetable_%'`.execute(db)
  await db
    .insertInto('monitor_stations')
    .values([
      {
        id: 60201184,
        diva: 60201184,
        name: 'Schottentor',
        municipality: 'Wien',
        lat: 48.2139,
        lon: 16.3623,
      },
      {
        id: 60201000,
        diva: 60201000,
        name: 'Rathaus',
        municipality: 'Wien',
        lat: 48.2105,
        lon: 16.3555,
      },
      {
        id: 60202000,
        diva: 60202000,
        name: 'Volkstheater',
        municipality: 'Wien',
        lat: 48.205,
        lon: 16.358,
      },
      {
        id: 60203121,
        diva: 60203121,
        name: 'Josefsplatz',
        municipality: 'Baden bei Wien',
        lat: 48.006,
        lon: 16.2338,
      },
    ])
    .execute()
  await assignStationsToWien(db)
  await db
    .insertInto('monitor_platforms')
    .values({
      id: 10,
      station_id: 60201184,
      rbl: 4201,
      line_name: 'U2',
      direction: 'H',
      sort_order: 1,
      platform_label: '2',
      lat: 48.2141,
      lon: 16.362,
    })
    .execute()
})

describe('timetable import', () => {
  it('imports a feed, links its stops and records the coverage', async () => {
    expect(await runImport(fakeDownload('mini-gtfs.zip'))).toBe('activated')

    const version = await db
      .selectFrom('timetable_feed_versions')
      .selectAll()
      .executeTakeFirstOrThrow()
    expect(version).toMatchObject({
      feed_key: 'wiener-linien',
      trip_count: 5,
      pattern_count: 3,
      etag: '"v1"',
    })
    const links = await db
      .selectFrom('timetable_stop_links')
      .selectAll()
      .orderBy('stop_id')
      .execute()
    expect(links.map((l) => [l.stop_id, l.station_id, l.platform_id])).toEqual([
      ['at:43:3121:0:1', 60203121, null],
      ['at:49:1000:0:1', 60201000, null],
      ['at:49:1184:0:10', 60201184, null],
      ['at:49:1184:0:2', 60201184, 10],
      ['at:49:2000:0:1', 60202000, null],
    ])
    const status = await db
      .selectFrom('source_status')
      .selectAll()
      .where('source', '=', 'timetable_wiener_linien')
      .executeTakeFirstOrThrow()
    expect(status.status).toBe('ok')
  })

  it('skips an unchanged feed via ETag but refreshes the links', async () => {
    await runImport(fakeDownload('mini-gtfs.zip'))
    await db.deleteFrom('timetable_stop_links').execute()
    const download = fakeDownload('not-modified')

    expect(await runImport(download)).toBe('unchanged')
    expect(download.mock.calls[0]![2]).toEqual({ etag: '"v1"', lastModified: null })
    expect(await db.selectFrom('timetable_stop_links').select('stop_id').execute()).toHaveLength(5)
  })

  it('treats a 304 without a stored version as stale instead of crashing', async () => {
    expect(await runImport(fakeDownload('not-modified'))).toBe('stale')
    const status = await db
      .selectFrom('source_status')
      .selectAll()
      .where('source', '=', 'timetable_wiener_linien')
      .executeTakeFirstOrThrow()
    expect(status.status).toBe('stale')
  })

  it('keeps the active version when a new one has far fewer trips', async () => {
    await runImport(fakeDownload('mini-gtfs.zip'))

    expect(await runImport(fakeDownload('mini-gtfs-truncated.zip', '"v2"'))).toBe('skipped')
    const versions = await db
      .selectFrom('timetable_feed_versions')
      .select(['etag', 'trip_count'])
      .execute()
    expect(versions).toEqual([{ etag: '"v1"', trip_count: 5 }])
  })

  it('replaces the previous version and deletes its rows', async () => {
    await runImport(fakeDownload('mini-gtfs.zip'))
    expect(await runImport(fakeDownload('mini-gtfs.zip', '"v2"'))).toBe('activated')

    const versions = await db.selectFrom('timetable_feed_versions').select(['id', 'etag']).execute()
    expect(versions).toEqual([{ id: 2, etag: '"v2"' }])
    const orphanTrips = await db
      .selectFrom('timetable_trips')
      .select('version_id')
      .where('version_id', '=', 1)
      .execute()
    expect(orphanTrips).toEqual([])
  })

  it('warns when the active timetable has run out', async () => {
    await runImport(fakeDownload('mini-gtfs.zip'), '2027-01-05')
    const status = await db
      .selectFrom('source_status')
      .selectAll()
      .where('source', '=', 'timetable_wiener_linien')
      .executeTakeFirstOrThrow()
    expect(status.status).toBe('stale')
    expect(status.message).toContain('2026-12-31 abgelaufen')
  })

  it('moves on to the previous year when the coming one is not published', async () => {
    const download = vi.fn(async (url: string, filePath: string): Promise<SafeDownloadOutcome> => {
      if (url.includes('2027')) return { ok: false, reason: 'http_status', status: 404 }
      await copyFile(path.join(fixtures, 'mini-gtfs.zip'), filePath)
      return {
        ok: true,
        notModified: false,
        bytes: 1,
        finalUrl: url,
        etag: null,
        lastModified: null,
      }
    })
    const outcome = await runTimetableImportJob({
      db,
      logger,
      profile: OEBB_PROFILE,
      urlTemplate: 'https://feeds.example/GTFS_Fahrplan_{year}.zip',
      today: '2026-12-13',
      download,
      minTripRatio: 0.8,
      expiryWarningDays: 14,
      importRunRetentionDays: 90,
      tmpDir: tmp,
    })

    expect(outcome).toBe('activated')
    expect(download.mock.calls.map((c) => c[0])).toEqual([
      'https://feeds.example/GTFS_Fahrplan_2027.zip',
      'https://feeds.example/GTFS_Fahrplan_2026.zip',
    ])
  })
})

describe('loadLinkTargets', () => {
  it('offers only stations of the given region, Vienna by default', async () => {
    await db
      .insertInto('monitor_stations')
      .values({
        id: 63209902,
        diva: 63209902,
        dhid: 'at:46:9902',
        name: 'Graz Mustergasse',
        municipality: 'Graz',
        lat: 47.0713,
        lon: 15.4313,
        source: 'mvo',
      })
      .execute()
    await db
      .insertInto('station_regions')
      .values({ station_id: 63209902, region: 'steiermark' })
      .execute()

    const wien = await loadLinkTargets(db)
    const steiermark = await loadLinkTargets(db, 'steiermark')

    expect(wien.stations.map((s) => s.id)).not.toContain(63209902)
    expect(wien.stations.map((s) => s.id)).toContain(60201184)
    expect(steiermark.stations).toEqual([
      { id: 63209902, diva: 63209902, dhid: 'at:46:9902', lat: 47.0713, lon: 15.4313 },
    ])
  })
})

describe('GET /v1/stations/{id}/timetable', () => {
  beforeEach(async () => {
    await runImport(fakeDownload('mini-gtfs.zip'))
  })

  it('lists the next departures with line, destination and platform', async () => {
    const { status, body } = await timetable(
      60201184,
      'from=2026-12-09T08:00:00%2B01:00&duration_minutes=60',
    )

    expect(status).toBe(200)
    expect(body.data.station).toEqual({ id: 60201184, name: 'Schottentor', municipality: 'Wien' })
    expect(body.data.departures).toEqual([
      {
        time_planned: '2026-12-09T08:02:00+01:00',
        line: 'U2',
        mode: 'u_bahn',
        operator: 'wiener-linien',
        towards: 'Seestadt',
        platform: '2',
        platform_id: 10,
        train_number: null,
        via: [],
      },
      expect.objectContaining({ time_planned: '2026-12-09T08:12:00+01:00', line: 'U2' }),
    ])
    expect(body.data.coverage).toEqual([
      {
        operator: 'wiener-linien',
        valid_from: '2026-12-01',
        valid_to: '2026-12-31',
        covers_requested_day: true,
      },
    ])
  })

  it('places trips after midnight on the right day', async () => {
    const { body } = await timetable(
      60201184,
      'from=2026-12-09T23:50:00%2B01:00&duration_minutes=120',
    )

    expect(body.data.departures.map((d) => [d.time_planned, d.line])).toEqual([
      ['2026-12-09T23:58:00+01:00', '1'],
      ['2026-12-10T01:10:00+01:00', 'U2'],
    ])
  })

  it('honours holidays and leaves out arrivals at the last stop', async () => {
    const holiday = await timetable(
      60201184,
      'from=2026-12-08T07:00:00%2B01:00&duration_minutes=120',
    )
    expect(holiday.body.data.departures).toEqual([])

    const terminus = await timetable(
      60203121,
      'from=2026-12-08T00:00:00%2B01:00&duration_minutes=1440',
    )
    expect(terminus.body.data.departures).toEqual([])
    const badner = await timetable(
      60202000,
      'from=2026-12-08T09:00:00%2B01:00&duration_minutes=120',
    )
    expect(badner.body.data.departures).toEqual([
      expect.objectContaining({ line: 'WLB', mode: 'badner_bahn', towards: 'Baden Josefsplatz' }),
    ])
  })

  it('reports a day outside the timetable and filters by operator', async () => {
    const outside = await timetable(60201184, 'from=2027-02-01T08:00:00%2B01:00')
    expect(outside.body.data.departures).toEqual([])
    expect(outside.body.data.coverage[0]?.covers_requested_day).toBe(false)

    const oebb = await timetable(60201184, 'from=2026-12-09T08:00:00%2B01:00&operator=oebb')
    expect(oebb.body.data).toMatchObject({ departures: [], coverage: [] })
  })

  it('answers 404 for an unknown station and 400 for a bad limit', async () => {
    expect((await timetable(1, '')).status).toBe(404)
    expect((await timetable(60201184, 'limit=500')).status).toBe(400)
  })
})

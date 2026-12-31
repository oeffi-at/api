// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { sql } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import pino from 'pino'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { runMonitorStaticImportJob } from '../../src/jobs/run-monitor-static-import.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import { WienerLinienMonitorStaticProvider } from '../../src/providers/wiener-linien/monitor-static-client.js'
import { mapMonitorStaticBatch } from '../../src/providers/wiener-linien/monitor-static-mapping.js'
import type { MonitorStaticBatch } from '../../src/providers/wiener-linien/monitor-static-mapping.js'
import type { DB } from '../../src/platform/database/types.js'
import { loadTestConfig } from './helpers/test-config.js'
import type { Kysely } from 'kysely'

/**
 * Regression coverage for the `wl_line_id` migration
 * (docs/adr/0025-monitor-line-route.md): `wl_monitor_routes_sample.csv`
 * (also used by monitor-static-mapping.test.ts) contains a `LineID` of
 * `9999999999` — outside PostgreSQL's signed `integer` range — on a
 * route-pattern row whose stop DOES resolve, so it's not dropped before the
 * DB write. With `wl_line_id integer`, inserting that row throws and rolls
 * back the whole transaction, silently failing the entire static directory
 * import over one unresolved line id. `bigint` (the column's actual type,
 * see the migration) must not have this failure mode.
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
const fixturesDir = path.join(
  __dirname,
  '..',
  '..',
  'src',
  'providers',
  'wiener-linien',
  'fixtures',
)
const logger = pino({ level: 'silent' })

const config = loadTestConfig()
let db: Kysely<DB>

function loadFixture(name: string): Promise<string> {
  return fs.readFile(path.join(fixturesDir, name), 'utf-8')
}

/**
 * Extends the real provider (rather than a structurally-similar standalone
 * class) because `runMonitorStaticImportJob` types its `provider` param as
 * the concrete `WienerLinienMonitorStaticProvider` class, which has a
 * private `config` field — TS only accepts a subclass there, not merely a
 * same-shaped class (private members make two otherwise-identical classes
 * nominally incompatible).
 */
class StubMonitorStaticProvider extends WienerLinienMonitorStaticProvider {
  constructor(private readonly batch: MonitorStaticBatch | null) {
    super({
      stationsCsvUrl: '',
      stopsCsvUrl: '',
      platformsCsvUrl: '',
      linesCsvUrl: '',
      routesCsvUrl: '',
      connectTimeoutMs: 0,
      totalTimeoutMs: 0,
      maxBytes: 0,
    })
  }
  override async fetchMonitorStaticData(): Promise<MonitorStaticBatch | null> {
    return this.batch
  }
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
  await sql`TRUNCATE TABLE monitor_platforms, monitor_stations, import_runs, source_status RESTART IDENTITY CASCADE`.execute(
    db,
  )
})

async function loadBatch(): Promise<MonitorStaticBatch> {
  const [stationsCsv, stopsCsv, platformsCsv, linesCsv, routesCsv] = await Promise.all([
    loadFixture('wl_monitor_stations_sample.csv'),
    loadFixture('wl_monitor_stops_sample.csv'),
    loadFixture('wl_monitor_platforms_sample.csv'),
    loadFixture('wl_monitor_lines_sample.csv'),
    loadFixture('wl_monitor_routes_sample.csv'),
  ])
  return mapMonitorStaticBatch(stationsCsv, stopsCsv, platformsCsv, linesCsv, routesCsv)
}

describe('monitor static import — regions (ADR-0057, Task 4a)', () => {
  it('stores every Wiener Linien station with source wiener_linien in the region wien, also on reimport', async () => {
    const batch = await loadBatch()
    const provider = new StubMonitorStaticProvider(batch)

    await runMonitorStaticImportJob({ db, logger, provider, importRunRetentionDays: 30 })
    await runMonitorStaticImportJob({ db, logger, provider, importRunRetentionDays: 30 })

    const stations = await db
      .selectFrom('monitor_stations')
      .select(['id', 'source', 'dhid'])
      .execute()
    expect(stations.length).toBeGreaterThan(0)
    expect(stations.every((s) => s.source === 'wiener_linien' && s.dhid === null)).toBe(true)

    const regions = await db
      .selectFrom('station_regions')
      .select(['station_id', 'region'])
      .execute()
    expect(regions).toHaveLength(stations.length)
    expect(new Set(regions.map((r) => r.region))).toEqual(new Set(['wien']))
  })
})

describe('monitor static import — only its own stations (ADR-0057, Task 4b)', () => {
  async function insertForeignStation(id: number) {
    await db
      .insertInto('monitor_stations')
      .values({
        id,
        diva: id,
        name: 'Graz Jakominiplatz',
        municipality: 'Graz',
        lat: 47.067,
        lon: 15.442,
        source: 'mvo',
        dhid: `at:46:${id}`,
      })
      .execute()
  }

  it('keeps a station of another source that the Wiener Linien data set does not contain', async () => {
    const provider = new StubMonitorStaticProvider(await loadBatch())
    await runMonitorStaticImportJob({ db, logger, provider, importRunRetentionDays: 30 })
    await insertForeignStation(64603040)

    const outcome = await runMonitorStaticImportJob({
      db,
      logger,
      provider,
      importRunRetentionDays: 30,
    })

    expect(outcome).toBe('success')
    const foreign = await db
      .selectFrom('monitor_stations')
      .select(['deleted', 'source'])
      .where('id', '=', 64603040)
      .executeTakeFirstOrThrow()
    expect(foreign).toEqual({ deleted: false, source: 'mvo' })
  })

  it('still trips the deletion guard on a shrunken data set, however many foreign stations exist', async () => {
    const sample = await loadBatch()
    // The fixture has too few stations for the guard (minimum 5): ten copies.
    const template = sample.stations[0]!
    const batch: MonitorStaticBatch = {
      ...sample,
      stations: Array.from({ length: 10 }, (_, i) => ({ ...template, diva: 60209000 + i })),
      platforms: [],
    }
    await runMonitorStaticImportJob({
      db,
      logger,
      provider: new StubMonitorStaticProvider(batch),
      importRunRetentionDays: 30,
    })
    // Many foreign stations must not dilute the ratio of missing WL stations.
    for (let i = 0; i < 200; i++) await insertForeignStation(64700000 + i)

    const shrunken: MonitorStaticBatch = { ...batch, stations: batch.stations.slice(0, 1) }
    const outcome = await runMonitorStaticImportJob({
      db,
      logger,
      provider: new StubMonitorStaticProvider(shrunken),
      importRunRetentionDays: 30,
    })

    expect(outcome).toBe('stale')
    const deleted = await db
      .selectFrom('monitor_stations')
      .select('id')
      .where('deleted', '=', true)
      .execute()
    expect(deleted).toEqual([])
  })
})

describe('monitor static import — wl_line_id overflow', () => {
  it('succeeds and persists an out-of-int32-range LineID rather than rolling back the whole batch', async () => {
    const batch = await loadBatch()
    // Sanity check on the fixture itself: this test only proves something if
    // the overflow case is actually present in what we're about to import.
    const overflowPlatform = batch.platforms.find((p) => p.lineId === '9999999999')
    expect(overflowPlatform).toBeDefined()

    const outcome = await runMonitorStaticImportJob({
      db,
      logger,
      provider: new StubMonitorStaticProvider(batch),
      importRunRetentionDays: 30,
    })

    expect(outcome).toBe('success')

    const row = await db
      .selectFrom('monitor_platforms')
      .select(['id', 'wl_line_id'])
      .where('rbl', '=', overflowPlatform!.rbl)
      .where('direction', '=', overflowPlatform!.direction)
      .where('wl_line_id', '=', '9999999999')
      .executeTakeFirstOrThrow()
    expect(row.wl_line_id).toBe('9999999999')
  })

  it('does not undo a manual station visibility override on reimport', async () => {
    const batch = await loadBatch()
    const stationId = batch.stations[0]!.diva
    const provider = new StubMonitorStaticProvider(batch)

    await runMonitorStaticImportJob({ db, logger, provider, importRunRetentionDays: 30 })
    await db
      .updateTable('monitor_stations')
      .set({ manually_hidden: true })
      .where('id', '=', stationId)
      .execute()
    await runMonitorStaticImportJob({ db, logger, provider, importRunRetentionDays: 30 })

    const station = await db
      .selectFrom('monitor_stations')
      .select(['deleted', 'manually_hidden'])
      .where('id', '=', stationId)
      .executeTakeFirstOrThrow()
    expect(station).toEqual({ deleted: false, manually_hidden: true })
  })

  it('carries a manual visibility override from a legacy station id sharing the DIVA', async () => {
    const batch = await loadBatch()
    const station = batch.stations[0]!
    await db
      .insertInto('monitor_stations')
      .values({
        id: 123,
        diva: station.diva,
        name: 'Legacy name',
        municipality: station.municipality,
        lat: station.lat,
        lon: station.lon,
        manually_hidden: true,
      })
      .execute()

    const outcome = await runMonitorStaticImportJob({
      db,
      logger,
      provider: new StubMonitorStaticProvider(batch),
      importRunRetentionDays: 30,
      deletionGuardMaxRatio: 1,
    })

    expect(outcome).toBe('success')
    const imported = await db
      .selectFrom('monitor_stations')
      .select(['deleted', 'manually_hidden'])
      .where('id', '=', station.diva)
      .executeTakeFirstOrThrow()
    expect(imported).toEqual({ deleted: false, manually_hidden: true })

    // Once the predecessor has been retired, an operator can make the active
    // station visible without the stale legacy override being copied back.
    await db
      .updateTable('monitor_stations')
      .set({ manually_hidden: false })
      .where('id', '=', station.diva)
      .execute()
    await runMonitorStaticImportJob({
      db,
      logger,
      provider: new StubMonitorStaticProvider(batch),
      importRunRetentionDays: 30,
    })

    const reimported = await db
      .selectFrom('monitor_stations')
      .select('manually_hidden')
      .where('id', '=', station.diva)
      .executeTakeFirstOrThrow()
    expect(reimported.manually_hidden).toBe(false)
  })

  it('reuses the same platform row on reimport instead of creating a duplicate route-pattern occurrence', async () => {
    const batch = await loadBatch()
    const provider = new StubMonitorStaticProvider(batch)

    await runMonitorStaticImportJob({ db, logger, provider, importRunRetentionDays: 30 })
    const countAfterFirst = await db
      .selectFrom('monitor_platforms')
      .select(db.fn.countAll().as('count'))
      .executeTakeFirstOrThrow()

    await runMonitorStaticImportJob({ db, logger, provider, importRunRetentionDays: 30 })
    const countAfterSecond = await db
      .selectFrom('monitor_platforms')
      .select(db.fn.countAll().as('count'))
      .executeTakeFirstOrThrow()

    expect(countAfterSecond.count).toBe(countAfterFirst.count)
    expect(Number(countAfterFirst.count)).toBe(batch.platforms.length)
  })
})

describe('monitor static import — line-route primary drift check (ADR-0038)', () => {
  /** A main route 10–50 plus a longer, equally mirrored extension 10–80 on one line. */
  function batchWith(ids: {
    main: [string, string]
    extension: [string, string]
  }): MonitorStaticBatch {
    const stationIds = [10, 20, 30, 40, 50, 60, 70, 80]
    const stations = stationIds.map((diva) => ({
      diva: 90_000 + diva,
      name: `S${diva}`,
      municipality: 'Wien',
      lat: 48.2,
      lon: 16.3,
    }))
    const pattern = (patternId: string, direction: string, sequence: number[]) =>
      sequence.map((station, index) => ({
        rbl: 70_000 + station * 10 + Number(direction),
        diva: 90_000 + station,
        lineId: '125',
        patternId,
        direction,
        sortOrder: index,
        platformLabel: null,
        lat: 48.2,
        lon: 16.3,
        lineName: '25',
      }))
    return {
      stations,
      platforms: [
        ...pattern(ids.main[0], '1', [10, 20, 30, 40, 50]),
        ...pattern(ids.main[1], '2', [50, 40, 30, 20, 10]),
        ...pattern(ids.extension[0], '1', [10, 20, 30, 40, 50, 60, 70, 80]),
        ...pattern(ids.extension[1], '2', [80, 70, 60, 50, 40, 30, 20, 10]),
      ],
    }
  }

  async function run(batch: MonitorStaticBatch) {
    return runMonitorStaticImportJob({
      db,
      logger,
      provider: new StubMonitorStaticProvider(batch),
      importRunRetentionDays: 30,
      // The renumbering drops a few rows; the deletion guard (a separate
      // mechanism) must not turn this run stale — the drift check is under test.
      deletionGuardMaxRatio: 1,
    })
  }

  async function lastRun() {
    return db
      .selectFrom('import_runs')
      .select(['status', 'message'])
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow()
  }

  it('does not run on the first import and stays silent for an unchanged data set', async () => {
    expect(await run(batchWith({ main: ['1', '2'], extension: ['17', '18'] }))).toBe('success')
    expect((await lastRun()).message).toBeNull()

    expect(await run(batchWith({ main: ['1', '2'], extension: ['17', '18'] }))).toBe('success')
    expect((await lastRun()).message).toBeNull()
  })

  it('surfaces a renumbering that swaps the primary in the import report, without correcting anything', async () => {
    await run(batchWith({ main: ['1', '2'], extension: ['17', '18'] }))

    // Renumbered source: the mirrored extension now has the lowest ids.
    expect(await run(batchWith({ main: ['17', '18'], extension: ['1', '2'] }))).toBe('success')

    const report = await lastRun()
    expect(report.status).toBe('success')
    expect(report.message).toContain('Linienverlauf-Drift (ADR-0038)')
    expect(report.message).toContain('Nichts wurde automatisch korrigiert')

    // Diagnostics only: the stored rows are exactly the new data set.
    const patterns = await db
      .selectFrom('monitor_platforms')
      .select(['pattern_id'])
      .where('deleted', '=', false)
      .distinct()
      .orderBy('pattern_id')
      .execute()
    expect(patterns.map((p) => p.pattern_id)).toEqual(['1', '17', '18', '2'])
  })
})

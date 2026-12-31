// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { copyFile } from 'node:fs/promises'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { sql } from 'kysely'
import type { Kysely } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import pino from 'pino'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { writeFile } from 'node:fs/promises'

import { retireMvoStations } from '../../src/modules/monitor/mvo-station-repository.js'
import {
  enforceMvoStationsAge,
  runMvoStationsImportJob,
} from '../../src/jobs/run-mvo-stations-import.js'
import type { MvoStationsClient } from '../../src/jobs/run-mvo-stations-import.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import type { MvoDataSet } from '../../src/providers/mvo/mvo-client.js'
import { assignStationsToWien } from './helpers/station-regions.js'
import { loadTestConfig } from './helpers/test-config.js'

/**
 * ADR-0057, Task 4c: the MVO station register against PostgreSQL. The MVO
 * platform is faked; the ZIP files hold invented rows in the format of data
 * set 46, no real MVO data.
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
const fixtures = path.join(__dirname, '..', '..', 'src', 'providers', 'mvo', 'fixtures')
const logger = pino({ level: 'silent' })
const config = loadTestConfig()
let db: Kysely<DB>

const NOW = new Date('2026-12-21T12:00:00Z')

function catalog(versionId: string, created: string): MvoDataSet[] {
  return [
    {
      id: '46',
      name: 'Haltestellen',
      active: true,
      licenseId: '1',
      activeVersions: [
        { year: '2027', versionId, created, fileName: 'haltestellen.zip', sizeBytes: 1000 },
      ],
    },
  ]
}

function fakeClient(
  sets: MvoDataSet[] | null,
  zipFile: string | null,
  licence: { id: string; endDate: string | null; accepted: string[] } = {
    id: '2',
    endDate: null,
    accepted: ['2'],
  },
) {
  const downloadFile = vi.fn(async (_id: string, _year: string, filePath: string) => {
    if (zipFile === null) await writeFile(filePath, 'kein ZIP')
    else await copyFile(path.join(fixtures, zipFile), filePath)
    return { ok: true as const, value: undefined }
  })
  const client: MvoStationsClient = {
    listDataSets: async () =>
      sets === null ? { ok: false, failure: 'network' } : { ok: true, value: sets },
    downloadFile: downloadFile as unknown as MvoStationsClient['downloadFile'],
    latestLicenseVersion: async () => ({
      ok: true,
      value: { id: licence.id, name: null, endDate: licence.endDate },
    }),
    acceptedLicenseVersions: async () => ({ ok: true, value: licence.accepted }),
  }
  return { client, downloadFile }
}

function run(client: MvoStationsClient, now = NOW, minStations = 1) {
  return runMvoStationsImportJob({
    db,
    logger,
    client,
    maxVersionAgeDays: 7,
    importRunRetentionDays: 30,
    now,
    minStations,
  })
}

async function station(id: number) {
  return db
    .selectFrom('monitor_stations')
    .select(['name', 'municipality', 'source', 'dhid', 'deleted'])
    .where('id', '=', id)
    .executeTakeFirst()
}

async function regionsOf(id: number) {
  const rows = await db
    .selectFrom('station_regions')
    .select('region')
    .where('station_id', '=', id)
    .orderBy('region')
    .execute()
  return rows.map((r) => r.region)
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
  await sql`TRUNCATE TABLE monitor_platforms, monitor_stations, mvo_data_set_versions, import_runs, source_status RESTART IDENTITY CASCADE`.execute(
    db,
  )
  // A stop outside Vienna that Wiener Linien also serve (like the Badner
  // Bahn), as the Wiener Linien import writes it.
  await db
    .insertInto('monitor_stations')
    .values({
      id: 60209906,
      diva: 60209906,
      name: 'Hauptplatz',
      municipality: 'Musterstadt',
      lat: 48.0012,
      lon: 16.2312,
    })
    .execute()
  await assignStationsToWien(db)
})

describe('MVO station import (ADR-0057, Task 4c)', () => {
  it('adds MVO stations, keeps Wiener Linien rows and leaves out retired, foreign and line-less ones', async () => {
    const { client } = fakeClient(catalog('v1', '2026-12-20T03:00:00Z'), 'mvo_haltestellen_v1.zip')

    expect(await run(client)).toBe('success')

    expect(await station(63209902)).toEqual({
      name: 'Graz Mustergasse',
      municipality: 'Graz',
      source: 'mvo',
      dhid: 'at:46:9902',
      deleted: false,
    })
    expect(await regionsOf(63209902)).toEqual(['steiermark'])

    // Wiener Linien wins: same row, short name, only DHID and the state added.
    expect(await station(60209906)).toEqual({
      name: 'Hauptplatz',
      municipality: 'Musterstadt',
      source: 'wiener_linien',
      dhid: 'at:43:9906',
      deleted: false,
    })
    expect(await regionsOf(60209906)).toEqual(['niederoesterreich', 'wien'])

    // A Vienna stop Wiener Linien does not know: stored, but not in wien.
    expect(await station(60209901)).toMatchObject({ source: 'mvo', deleted: false })
    expect(await regionsOf(60209901)).toEqual([])

    for (const left of [63209903, 53099904, 60199905]) {
      expect(await station(left)).toBeUndefined()
    }
  })

  it('does not download an unchanged version again', async () => {
    const first = fakeClient(catalog('v1', '2026-12-20T03:00:00Z'), 'mvo_haltestellen_v1.zip')
    await run(first.client)
    const second = fakeClient(catalog('v1', '2026-12-20T03:00:00Z'), 'mvo_haltestellen_v1.zip')

    expect(await run(second.client)).toBe('unchanged')
    expect(second.downloadFile).not.toHaveBeenCalled()
  })

  it('retires an MVO station missing from a new version, never a Wiener Linien one', async () => {
    await run(fakeClient(catalog('v1', '2026-12-20T03:00:00Z'), 'mvo_haltestellen_v1.zip').client)

    const outcome = await run(
      fakeClient(catalog('v2', '2026-12-21T03:00:00Z'), 'mvo_haltestellen_v2.zip').client,
    )

    expect(outcome).toBe('success')
    expect(await station(63209902)).toMatchObject({ deleted: true })
    expect(await station(60209906)).toMatchObject({ deleted: false, source: 'wiener_linien' })
  })

  it('hides every MVO station once the imported version is too old, even without the platform (L1)', async () => {
    await run(fakeClient(catalog('v1', '2026-12-20T03:00:00Z'), 'mvo_haltestellen_v1.zip').client)

    const later = new Date('2026-12-28T12:00:00Z')
    const outcome = await run(fakeClient(null, 'mvo_haltestellen_v1.zip').client, later)

    expect(outcome).toBe('stale')
    expect(await station(63209902)).toMatchObject({ deleted: true })
    expect(await station(60209901)).toMatchObject({ deleted: true })
    // Wiener Linien rows stay, without what MVO added to them.
    expect(await station(60209906)).toMatchObject({ deleted: false, dhid: null })
    expect(await regionsOf(60209906)).toEqual(['wien'])
    const status = await db
      .selectFrom('source_status')
      .select(['status', 'message'])
      .where('source', '=', 'stations_mvo')
      .executeTakeFirstOrThrow()
    expect(status.message).toContain('ausgeblendet')
  })

  it('refuses a version that is already older than the limit', async () => {
    const { client, downloadFile } = fakeClient(
      catalog('v1', '2026-12-01T03:00:00Z'),
      'mvo_haltestellen_v1.zip',
    )

    expect(await run(client)).toBe('stale')
    expect(downloadFile).not.toHaveBeenCalled()
    expect(await station(63209902)).toBeUndefined()
  })

  it('hides old data when a newer file cannot be read (L1 after the download)', async () => {
    await run(fakeClient(catalog('v1', '2026-12-20T03:00:00Z'), 'mvo_haltestellen_v1.zip').client)

    const later = new Date('2026-12-28T12:00:00Z')
    const outcome = await run(fakeClient(catalog('v3', '2026-12-28T03:00:00Z'), null).client, later)

    expect(outcome).toBe('error')
    expect(await station(63209902)).toMatchObject({ deleted: true })
  })

  it('applies the age limit while the import is switched off (L1)', async () => {
    await run(fakeClient(catalog('v1', '2026-12-20T03:00:00Z'), 'mvo_haltestellen_v1.zip').client)

    expect(await enforceMvoStationsAge({ db, logger, maxVersionAgeDays: 7, now: NOW })).toBeNull()
    expect(await station(63209902)).toMatchObject({ deleted: false })

    const later = new Date('2026-12-28T12:00:00Z')
    expect(await enforceMvoStationsAge({ db, logger, maxVersionAgeDays: 7, now: later })).toContain(
      'ausgeblendet',
    )
    expect(await station(63209902)).toMatchObject({ deleted: true })
  })

  it.each([
    ['a new licence version', { id: '3', endDate: null, accepted: ['2', '3'] }],
    ['an ended licence version', { id: '2', endDate: '2027-01-01', accepted: ['2'] }],
    ['a licence the account has not accepted', { id: '2', endDate: null, accepted: [] }],
  ])('does not download with %s (L5)', async (_label, licence) => {
    const { client, downloadFile } = fakeClient(
      catalog('v1', '2026-12-20T03:00:00Z'),
      'mvo_haltestellen_v1.zip',
      licence,
    )

    expect(await run(client)).toBe('stale')
    expect(downloadFile).not.toHaveBeenCalled()
    expect(await station(63209902)).toBeUndefined()
  })

  it('moves a DHID to the station that now carries it, without failing on the unique index', async () => {
    await db
      .insertInto('monitor_stations')
      .values({
        id: 63299999,
        diva: 63299999,
        name: 'Alte Nummer',
        municipality: 'Graz',
        lat: 47.07,
        lon: 15.42,
        source: 'mvo',
        dhid: 'at:46:9902',
      })
      .execute()

    const outcome = await run(
      fakeClient(catalog('v1', '2026-12-20T03:00:00Z'), 'mvo_haltestellen_v1.zip').client,
    )

    expect(outcome).toBe('success')
    expect(await station(63209902)).toMatchObject({ dhid: 'at:46:9902', deleted: false })
    expect(await station(63299999)).toMatchObject({ dhid: null, deleted: true })
  })

  it('never retires a row the Wiener Linien import holds', async () => {
    await retireMvoStations(db, [60209906])

    expect(await station(60209906)).toMatchObject({ deleted: false, source: 'wiener_linien' })
  })

  it('rolls the whole file back when the deletion guard trips', async () => {
    await run(fakeClient(catalog('v1', '2026-12-20T03:00:00Z'), 'mvo_haltestellen_v1.zip').client)
    await db
      .updateTable('monitor_stations')
      .set({ name: 'Vorher' })
      .where('id', '=', 60209901)
      .execute()
    // More MVO stations than the new file holds: most would go.
    await db
      .insertInto('monitor_stations')
      .values(
        [1, 2, 3, 4, 5, 6].map((n) => ({
          id: 63290000 + n,
          diva: 63290000 + n,
          name: `Halt ${n}`,
          municipality: 'Graz',
          lat: 47.07,
          lon: 15.42,
          source: 'mvo',
          dhid: `at:46:9000${n}`,
        })),
      )
      .execute()

    const outcome = await run(
      fakeClient(catalog('v2', '2026-12-21T03:00:00Z'), 'mvo_haltestellen_v2.zip').client,
    )

    expect(outcome).toBe('stale')
    expect(await station(63209902)).toMatchObject({ deleted: false })
    expect(await station(60209901)).toMatchObject({ name: 'Vorher' })
    const stored = await db
      .selectFrom('mvo_data_set_versions')
      .select('version_id')
      .executeTakeFirstOrThrow()
    expect(stored.version_id).toBe('v1')
  })

  it('rejects a first file with too few stations instead of pinning its version', async () => {
    const outcome = await run(
      fakeClient(catalog('v1', '2026-12-20T03:00:00Z'), 'mvo_haltestellen_v1.zip').client,
      NOW,
      100,
    )

    expect(outcome).toBe('stale')
    expect(await station(63209902)).toBeUndefined()
    expect(await db.selectFrom('mvo_data_set_versions').selectAll().execute()).toEqual([])
  })

  it('checks the licence also when the file is unchanged (L5)', async () => {
    await run(fakeClient(catalog('v1', '2026-12-20T03:00:00Z'), 'mvo_haltestellen_v1.zip').client)
    const { client, downloadFile } = fakeClient(
      catalog('v1', '2026-12-20T03:00:00Z'),
      'mvo_haltestellen_v1.zip',
      { id: '2', endDate: '2026-12-21', accepted: ['2'] },
    )

    expect(await run(client)).toBe('stale')
    expect(downloadFile).not.toHaveBeenCalled()
    const status = await db
      .selectFrom('source_status')
      .select('message')
      .where('source', '=', 'stations_mvo')
      .executeTakeFirstOrThrow()
    expect(status.message).toContain('version_ended')
  })

  it('keeps the last file as the guard baseline after L1 has hidden everything', async () => {
    await run(fakeClient(catalog('v1', '2026-12-20T03:00:00Z'), 'mvo_haltestellen_v1.zip').client)
    // As if the last file had held many more stations than the next one.
    await db.updateTable('mvo_data_set_versions').set({ station_count: 100 }).execute()
    const later = new Date('2026-12-28T12:00:00Z')
    await run(fakeClient(null, 'mvo_haltestellen_v1.zip').client, later)
    expect(await station(60209901)).toMatchObject({ deleted: true })

    const outcome = await run(
      fakeClient(catalog('v2', '2026-12-28T03:00:00Z'), 'mvo_haltestellen_v2.zip').client,
      later,
    )

    expect(outcome).toBe('stale')
    expect(await station(60209901)).toMatchObject({ deleted: true })
    const stored = await db
      .selectFrom('mvo_data_set_versions')
      .select(['version_id', 'station_count'])
      .executeTakeFirstOrThrow()
    expect(stored).toEqual({ version_id: 'v1', station_count: 100 })
  })

  it('stores how many stations the imported file held', async () => {
    await run(fakeClient(catalog('v1', '2026-12-20T03:00:00Z'), 'mvo_haltestellen_v1.zip').client)

    const stored = await db
      .selectFrom('mvo_data_set_versions')
      .select('station_count')
      .executeTakeFirstOrThrow()
    expect(stored.station_count).toBe(3)
  })
})

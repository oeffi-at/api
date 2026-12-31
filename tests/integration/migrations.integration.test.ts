// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { sql } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { closeDb, createDb } from '../../src/platform/database/db.js'
import { loadTestConfig } from './helpers/test-config.js'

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

describe('database migrations', () => {
  const config = loadTestConfig()
  const db = createDb(config, { max: 2 })
  const migrator = new Migrator({
    db,
    provider: new FileMigrationProvider({ fs, path, migrationFolder }),
  })

  beforeAll(async () => {
    // Start from a clean slate regardless of what a previous run — or an
    // earlier integration file sharing this database — left behind. Data
    // first: some down() migrations refuse to run over rows they cannot
    // reconcile (e.g. ADR-0024's retired external_references left by the
    // import tests), which made this file's outcome depend on test order.
    await truncateApplicationTables()
    // Down to the PostGIS migration, keeping only the extension: every
    // application table is dropped and recreated by the tests below. Not
    // Kysely's NO_MIGRATIONS — its last step drops the extension, which a
    // non-owner test role may not do. (This used to pass the string
    // 'NO_MIGRATIONS', which Kysely looks up as a migration name; the
    // unchecked "doesn't exist" error silently left the database as it was,
    // so the file ran on whatever earlier files had left behind.)
    const { error } = await migrator.migrateTo('20260816120000_enable_postgis')
    if (error) {
      throw error
    }
  })

  async function ensureLatest() {
    const { error } = await migrator.migrateToLatest()
    expect(error).toBeUndefined()
  }

  /** Empties every application table that currently exists — never Kysely's own bookkeeping. */
  async function truncateApplicationTables() {
    const tables = await sql<{ table_name: string }>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = current_schema()
        AND table_type = 'BASE TABLE'
        AND table_name NOT IN ('kysely_migration', 'kysely_migration_lock', 'spatial_ref_sys')
    `.execute(db)
    if (tables.rows.length === 0) {
      return
    }
    await sql`TRUNCATE TABLE ${sql.join(tables.rows.map((r) => sql.id(r.table_name)))} RESTART IDENTITY CASCADE`.execute(
      db,
    )
  }

  afterAll(async () => {
    await closeDb(db)
  })

  it('runs forward against a fresh database without error', async () => {
    const { error, results } = await migrator.migrateToLatest()

    expect(error).toBeUndefined()
    expect(results).toBeDefined()
    expect(results?.every((r) => r.status === 'Success')).toBe(true)

    const extensions = await sql<{ extname: string }>`select extname from pg_extension`.execute(db)
    expect(extensions.rows.map((r) => r.extname)).toContain('postgis')
  })

  it('is reproducible: a second run against the now-migrated database is a no-op', async () => {
    await ensureLatest()
    const { error, results } = await migrator.migrateToLatest()

    expect(error).toBeUndefined()
    expect(results).toHaveLength(0)
  })

  describe('20260926120000_seed_monitor_station_legacy_ids', () => {
    // Self-sufficient regardless of test order: starts from the latest schema.
    beforeEach(ensureLatest)

    const beforeSeed = '20260920120000_monitor_station_legacy_ids'
    const countLegacyIds = async () => {
      const result = await sql<{
        count: string
      }>`select count(*) as count from monitor_station_legacy_ids`.execute(db)
      return Number(result.rows[0]?.count)
    }

    // Targets the seed by name instead of relying on a fresh database: other
    // integration files may run first and truncate the mapping table.
    it('seeds every frozen legacy id without historic rows and keeps them on rollback', async () => {
      expect((await migrator.migrateTo(beforeSeed)).error).toBeUndefined()
      await sql`TRUNCATE TABLE monitor_station_legacy_ids`.execute(db)

      expect((await migrator.migrateToLatest()).error).toBeUndefined()
      // Every HALTESTELLEN_ID of the frozen source (ADR-0033) differs from its DIVA.
      expect(await countLegacyIds()).toBe(1959)
      const belvederegasse = await sql<{
        diva: number
      }>`select diva from monitor_station_legacy_ids where legacy_id = 1085613576`.execute(db)
      expect(belvederegasse.rows).toEqual([{ diva: 60200120 }])

      // The previous release keeps resolving legacy bookmarks after a rollback.
      expect((await migrator.migrateTo(beforeSeed)).error).toBeUndefined()
      expect(await countLegacyIds()).toBe(1959)
      expect((await migrator.migrateToLatest()).error).toBeUndefined()
    })
  })

  describe('20260919120000_external_references_retirement (ADR-0024)', () => {
    // Self-sufficient regardless of test order: starts from the latest schema.
    beforeEach(ensureLatest)

    it('refuses to roll back once an external_id has actually been retired', async () => {
      // The exact shape ADR-0024's retirement mechanism produces once it has
      // processed one reused id (see disruptions-repository.ts's
      // retireExternalReference): a retired row plus its live successor,
      // sharing the same (entity_type, provider_id, external_id) triple —
      // entity_id has no FK, so no disruption row is needed to reproduce it.
      try {
        await sql`
        INSERT INTO external_references (entity_type, entity_id, provider_id, external_id, retired_at)
        VALUES ('disruption', 1, 'wiener-linien', 'migration-test-dup', now())
      `.execute(db)
        await sql`
        INSERT INTO external_references (entity_type, entity_id, provider_id, external_id, retired_at)
        VALUES ('disruption', 2, 'wiener-linien', 'migration-test-dup', NULL)
      `.execute(db)

        // Targets the migration right before this one by name, not
        // `migrateDown()` (rolls back exactly one step, whichever migration
        // happens to be newest) — this test exercises this specific
        // migration's down() guard and must keep doing so as later migrations
        // are added on top.
        const { error } = await migrator.migrateTo('20260918130000_editorial_notices')

        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toMatch(/irreversible/)

        // Must not have been rolled back — the column this migration adds is
        // still there.
        const column = await sql<{ column_name: string }>`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'external_references' AND column_name = 'retired_at'
      `.execute(db)
        expect(column.rows).toHaveLength(1)
      } finally {
        await sql`DELETE FROM external_references WHERE external_id = 'migration-test-dup'`.execute(
          db,
        )
      }
    })

    it('rolls back cleanly when nothing has been retired, and forward again restores the latest schema', async () => {
      // Owns its precondition instead of assuming the tests before it
      // cleaned up after themselves.
      await sql`DELETE FROM external_references WHERE retired_at IS NOT NULL`.execute(db)
      const down = await migrator.migrateTo('20260918130000_editorial_notices')
      expect(down.error).toBeUndefined()
      expect(down.results?.every((r) => r.status === 'Success')).toBe(true)

      const up = await migrator.migrateToLatest()
      expect(up.error).toBeUndefined()
      expect(up.results?.every((r) => r.status === 'Success')).toBe(true)
    })
  })

  describe('20260927130000_disruption_member_state (ADR-0035)', () => {
    // Self-sufficient regardless of test order: starts from the latest schema.
    beforeEach(ensureLatest)

    const memberStateTable = async () =>
      (
        await sql<{ table_name: string }>`
          SELECT table_name FROM information_schema.tables
          WHERE table_name = 'disruption_member_state'
        `.execute(db)
      ).rows.length

    it('follows its external_reference (ON DELETE CASCADE) and rolls back cleanly even with data', async () => {
      const ref = await sql<{ id: string }>`
        INSERT INTO external_references (entity_type, entity_id, provider_id, external_id)
        VALUES ('disruption', 1, 'wiener-linien', 'migration-test-member')
        RETURNING id
      `.execute(db)
      const refId = ref.rows[0]?.id
      try {
        await sql`
          INSERT INTO disruption_member_state (external_reference_id, end_time, resume_time)
          VALUES (${refId}, now(), NULL)
        `.execute(db)
        const state = await sql<{ is_present: boolean; missing_since_at: Date | null }>`
          SELECT is_present, missing_since_at FROM disruption_member_state WHERE external_reference_id = ${refId}
        `.execute(db)
        expect(state.rows).toEqual([{ is_present: true, missing_since_at: null }])

        const down = await migrator.migrateTo('20260927120000_machine_translation')
        expect(down.error).toBeUndefined()
        expect(await memberStateTable()).toBe(0)

        const up = await migrator.migrateToLatest()
        expect(up.error).toBeUndefined()
        expect(await memberStateTable()).toBe(1)

        await sql`
          INSERT INTO disruption_member_state (external_reference_id) VALUES (${refId})
        `.execute(db)
        await sql`DELETE FROM external_references WHERE id = ${refId}`.execute(db)
        const left = await sql<{ count: string }>`
          SELECT count(*) AS count FROM disruption_member_state WHERE external_reference_id = ${refId}
        `.execute(db)
        expect(Number(left.rows[0]?.count)).toBe(0)
      } finally {
        await sql`DELETE FROM external_references WHERE external_id = 'migration-test-member'`.execute(
          db,
        )
      }
    })
  })

  describe('20260927120000_machine_translation', () => {
    // Self-sufficient regardless of test order: starts from the latest schema.
    beforeEach(ensureLatest)

    const tables = async () =>
      (
        await sql<{ table_name: string }>`
          SELECT table_name FROM information_schema.tables
          WHERE table_name LIKE 'translation_%' ORDER BY table_name
        `.execute(db)
      ).rows.map((r) => r.table_name)

    it('only adds tables, never sets a watermark, and rolls back cleanly', async () => {
      expect(await tables()).toEqual([
        'translation_cache',
        'translation_failures',
        'translation_usage',
        'translation_watermarks',
      ])

      const down = await migrator.migrateTo('20260926120000_seed_monitor_station_legacy_ids')
      expect(down.error).toBeUndefined()
      expect(await tables()).toEqual([])

      const up = await migrator.migrateToLatest()
      expect(up.error).toBeUndefined()
      const watermarks = await sql<{
        count: string
      }>`SELECT count(*) AS count FROM translation_watermarks`.execute(db)
      expect(Number(watermarks.rows[0]?.count)).toBe(0)
    })
  })

  describe('20261221120000_station_regions (ADR-0057, Task 4a)', () => {
    beforeEach(ensureLatest)

    async function insertStation(id: number, source?: string) {
      await sql`
        INSERT INTO monitor_stations (id, diva, name, municipality, lat, lon)
        VALUES (${id}, ${id}, 'Migrationstest', 'Wien', 48.2, 16.37)
      `.execute(db)
      if (source) {
        await sql`UPDATE monitor_stations SET source = ${source} WHERE id = ${id}`.execute(db)
      }
    }

    afterEach(async () => {
      await sql`DELETE FROM monitor_stations WHERE name = 'Migrationstest'`.execute(db)
    })

    it('puts existing stations into wien with source wiener_linien and rolls back cleanly', async () => {
      const down = await migrator.migrateTo('20261213120000_timetable')
      expect(down.error).toBeUndefined()
      await sql`
        INSERT INTO monitor_stations (id, diva, name, municipality, lat, lon)
        VALUES (60201349, 60201349, 'Migrationstest', 'Wien', 48.18, 16.37)
      `.execute(db)

      const up = await migrator.migrateToLatest()
      expect(up.error).toBeUndefined()

      const station = await sql<{ source: string; dhid: string | null }>`
        SELECT source, dhid FROM monitor_stations WHERE id = 60201349
      `.execute(db)
      expect(station.rows).toEqual([{ source: 'wiener_linien', dhid: null }])
      const regions = await sql<{ region: string }>`
        SELECT region FROM station_regions WHERE station_id = 60201349
      `.execute(db)
      expect(regions.rows).toEqual([{ region: 'wien' }])
      const states = await sql<{ slug: string; dhid_prefix: string }>`
        SELECT slug, dhid_prefix FROM regions ORDER BY dhid_prefix
      `.execute(db)
      expect(states.rows).toHaveLength(9)
      expect(states.rows[5]).toEqual({ slug: 'steiermark', dhid_prefix: 'at:46' })
      expect(states.rows[8]).toEqual({ slug: 'wien', dhid_prefix: 'at:49' })

      const again = await migrator.migrateTo('20261213120000_timetable')
      expect(again.error).toBeUndefined()
      const columns = await sql<{ column_name: string }>`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'monitor_stations' AND column_name IN ('source', 'dhid')
      `.execute(db)
      expect(columns.rows).toEqual([])
    })

    it('refuses to roll back while stations of another source exist', async () => {
      await insertStation(99000001, 'mvo')
      const down = await migrator.migrateTo('20261213120000_timetable')
      expect(down.error).toBeDefined()
      await sql`DELETE FROM monitor_stations WHERE id = 99000001`.execute(db)
    })
  })
})

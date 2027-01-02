// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Kysely, PostgresDialect, sql } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import { Pool } from 'pg'
import pino from 'pino'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createApp } from '../../src/app/app.js'
import { runStaticDataImportJob } from '../../src/jobs/run-static-data-import.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import { markStopsDeleted, upsertStop } from '../../src/modules/stops/stops-repository.js'
import type { DB } from '../../src/platform/database/types.js'
import type {
  StaticTransitDataBatch,
  StaticTransitDataProvider,
} from '../../src/modules/shared/static-transit-data-provider.js'
import { WienerLinienStaticDataProvider } from '../../src/providers/wiener-linien/static-data-client.js'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch.js'
import { loadTestConfig } from './helpers/test-config.js'

/**
 * End-to-end coverage of the static-data import (Phase 5, module 3 — see
 * docs/adr/0011-static-data-scope-and-map-endpoint.md): idempotency,
 * stop deletion-guarded retirement, GET /v1/map's GeoJSON + ETag/304
 * behavior, and GET /v1/context's real `map_revision`. Mirrors
 * weather.integration.test.ts's approach of stubbing at the capability
 * interface (StaticTransitDataProvider), not the HTTP layer — fetch/parse
 * for the real WFS feeds is already covered by
 * providers/wiener-linien/static-data-{client,mapping}.test.ts.
 */

class StubStaticTransitDataProvider implements StaticTransitDataProvider {
  readonly providerId = 'wiener-linien'
  constructor(private readonly batch: StaticTransitDataBatch | null) {}
  async fetchStaticData(): Promise<StaticTransitDataBatch | null> {
    return this.batch
  }
}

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

async function truncateDynamicTables(): Promise<void> {
  await sql`TRUNCATE TABLE stop_lines, stops, lines, map_state, import_runs, source_status RESTART IDENTITY CASCADE`.execute(
    db,
  )
}

function runImport(batch: StaticTransitDataBatch | null, deletionGuardMaxRatio?: number) {
  return runStaticDataImportJob({
    db,
    logger,
    provider: new StubStaticTransitDataProvider(batch),
    importRunRetentionDays: config.IMPORT_RUN_RETENTION_DAYS,
    deletionGuardMaxRatio,
  })
}

function stop(
  externalId: string,
  name: string,
  lat: number,
  lon: number,
  lineNames: string[] = [],
) {
  return { externalId, name, shortName: name, lat, lon, lineNames }
}

function lineGeom(lineName: string, offset = 0) {
  return {
    lineName,
    path: [[16 + offset, 48] as [number, number], [16.01 + offset, 48.01] as [number, number]],
  }
}

beforeAll(async () => {
  db = createDb(config, { max: 3 })
  const migrator = new Migrator({
    db,
    provider: new FileMigrationProvider({ fs, path, migrationFolder }),
  })
  const { error } = await migrator.migrateToLatest()
  if (error) {
    throw error
  }
})

afterAll(async () => {
  await closeDb(db)
})

beforeEach(async () => {
  await truncateDynamicTables()
})

describe('static data import — idempotency and stop retirement', () => {
  it('creates stops and line geometry on first import', async () => {
    const outcome = await runImport({
      stops: [stop('1', 'Stop A', 48.2, 16.3, ['U1'])],
      lineGeometries: [lineGeom('U1')],
    })

    expect(outcome).toBe('success')

    const stopRow = await db
      .selectFrom('stops')
      .selectAll()
      .where('external_id', '=', '1')
      .executeTakeFirstOrThrow()
    expect(stopRow.name).toBe('Stop A')
    expect(stopRow.deleted).toBe(false)

    const lineRow = await db
      .selectFrom('lines')
      .select(['id', 'mode_id', 'geom'])
      .where('name', '=', 'U1')
      .executeTakeFirstOrThrow()
    expect(lineRow.geom).not.toBeNull()
    // classifyLineMode resolves "U1" to the seeded u_bahn mode.
    expect(lineRow.mode_id).not.toBeNull()

    const association = await db
      .selectFrom('stop_lines')
      .selectAll()
      .where('stop_id', '=', stopRow.id)
      .where('line_id', '=', lineRow.id)
      .executeTakeFirst()
    expect(association).toBeDefined()
  })

  it('is idempotent: re-importing the identical batch creates no duplicate rows', async () => {
    const batch = {
      stops: [stop('1', 'Stop A', 48.2, 16.3, ['U1'])],
      lineGeometries: [lineGeom('U1')],
    }

    await runImport(batch)
    const outcome = await runImport(batch)

    expect(outcome).toBe('success')
    const stopCount = await db
      .selectFrom('stops')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .executeTakeFirst()
    expect(Number(stopCount?.count)).toBe(1)
  })

  it('marks a stop deleted once it disappears from a later import (small dataset, within the deletion-guard absolute threshold)', async () => {
    await runImport({ stops: [stop('1', 'Stop A', 48.2, 16.3)], lineGeometries: [] })
    await runImport({ stops: [], lineGeometries: [] })

    const stopRow = await db
      .selectFrom('stops')
      .selectAll()
      .where('external_id', '=', '1')
      .executeTakeFirstOrThrow()
    expect(stopRow.deleted).toBe(true)
  })

  it('un-deletes a stop that reappears in a later import', async () => {
    await runImport({ stops: [stop('1', 'Stop A', 48.2, 16.3)], lineGeometries: [] })
    await runImport({ stops: [], lineGeometries: [] })
    await runImport({ stops: [stop('1', 'Stop A', 48.2, 16.3)], lineGeometries: [] })

    const stopRow = await db
      .selectFrom('stops')
      .selectAll()
      .where('external_id', '=', '1')
      .executeTakeFirstOrThrow()
    expect(stopRow.deleted).toBe(false)
  })

  it('blocks mass-termination when far more stops than the active baseline disappear', async () => {
    const stops = Array.from({ length: 6 }, (_, i) =>
      stop(`${i}`, `Stop ${i}`, 48.2, 16.3 + i * 0.01),
    )
    await runImport({ stops, lineGeometries: [] })

    const outcome = await runImport({ stops: [], lineGeometries: [] })

    expect(outcome).toBe('stale')
    const activeCount = await db
      .selectFrom('stops')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .where('deleted', '=', false)
      .executeTakeFirst()
    expect(Number(activeCount?.count)).toBe(6)
  })

  // A guard-blocked run keeps map_revision on purpose, so it must not have
  // changed the data that revision describes either: old revision + already
  // modified stops/lines is not an allowed state (ADR-0011 Nachtrag).
  it('leaves stops, stop_lines, lines and geometry unchanged on a guard-blocked snapshot', async () => {
    const stops = Array.from({ length: 6 }, (_, i) =>
      stop(`${i}`, `Stop ${i}`, 48.2, 16.3 + i * 0.01, ['U1']),
    )
    expect(await runImport({ stops, lineGeometries: [lineGeom('U1')] })).toBe('success')

    const snapshot = async () => ({
      stops: (
        await sql<{
          id: number
          external_id: string
          name: string
          geom: string
          deleted: boolean
        }>`
          SELECT id, external_id, name, ST_AsText(geom) AS geom, deleted FROM stops ORDER BY id
        `.execute(db)
      ).rows,
      stopLines: await db
        .selectFrom('stop_lines')
        .select(['stop_id', 'line_id'])
        .orderBy('stop_id')
        .orderBy('line_id')
        .execute(),
      lines: (
        await sql<{ id: number; name: string; geom: string | null }>`
          SELECT id, name, ST_AsText(geom) AS geom FROM lines ORDER BY id
        `.execute(db)
      ).rows,
      mapState: await db.selectFrom('map_state').select(['revision']).execute(),
    })
    const before = await snapshot()

    // Four of six stops vanish (67% > 50%), one survivor is renamed and moved,
    // U1 gets a new geometry and a brand-new line appears.
    const outcome = await runImport({
      stops: [
        stop('0', 'Stop 0 renamed', 48.3, 16.5, ['U1', 'U9']),
        stop('1', 'Stop 1', 48.2, 16.31, ['U1']),
      ],
      lineGeometries: [lineGeom('U1', 0.5), lineGeom('U9')],
    })

    expect(outcome).toBe('stale')
    expect(await snapshot()).toEqual(before)
    const lastRun = await db
      .selectFrom('import_runs')
      .select(['status'])
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow()
    expect(lastRun.status).toBe('stale')
  })

  // An unchanged end state alone cannot tell "never written" from "written
  // and rolled back" — and the latter meant rolling back ~10k rows per
  // blocked run against the live feed. The recorder proves the guard
  // decides before the transaction issues its first write; the sequences
  // prove it too, since a rolled-back INSERT still advances them.
  it('decides the deletion guard before any mutating write', async () => {
    const stops = Array.from({ length: 6 }, (_, i) =>
      stop(`${i}`, `Stop ${i}`, 48.2, 16.3 + i * 0.01, ['U1']),
    )
    expect(await runImport({ stops, lineGeometries: [lineGeom('U1')] })).toBe('success')

    const state = async () => ({
      stops: (
        await sql`SELECT id, external_id, name, short_name, ST_AsText(geom) AS geom, deleted FROM stops ORDER BY id`.execute(
          db,
        )
      ).rows,
      stopLines: (await sql`SELECT stop_id, line_id FROM stop_lines ORDER BY 1, 2`.execute(db))
        .rows,
      lines: (
        await sql`SELECT id, operator_id, mode_id, name, color, deleted, ST_AsText(geom) AS geom FROM lines ORDER BY id`.execute(
          db,
        )
      ).rows,
      mapState: (await sql`SELECT revision, updated_at FROM map_state`.execute(db)).rows,
      sequences: (
        await sql`
          SELECT
            (SELECT last_value FROM pg_sequences WHERE sequencename = 'stops_id_seq') AS stops,
            (SELECT last_value FROM pg_sequences WHERE sequencename = 'lines_id_seq') AS lines
        `.execute(db)
      ).rows,
    })
    const before = await state()

    const statements: string[] = []
    const recordingDb = new Kysely<DB>({
      dialect: new PostgresDialect({
        pool: new Pool({
          host: config.DB_HOST,
          port: config.DB_PORT,
          database: config.DB_NAME,
          user: config.DB_USER,
          password: config.DB_PASSWORD,
          max: 3,
        }),
      }),
      log: (event) => {
        statements.push(event.query.sql)
      },
    })

    let outcome
    try {
      // Four of six stops vanish (67% > 50%); the survivors are renamed and
      // moved, U1 gets a new geometry, U9 and a brand-new stop appear —
      // every write path of an accepted plan would have something to do.
      outcome = await runStaticDataImportJob({
        db: recordingDb,
        logger,
        provider: new StubStaticTransitDataProvider({
          stops: [
            stop('0', 'Stop 0 renamed', 48.3, 16.5, ['U1', 'U9']),
            stop('1', 'Stop 1', 48.2, 16.31, ['U9']),
            stop('99', 'Brand new', 48.25, 16.4, ['U9']),
          ],
          lineGeometries: [lineGeom('U1', 0.5), lineGeom('U9')],
        }),
        importRunRetentionDays: config.IMPORT_RUN_RETENTION_DAYS,
      })
    } finally {
      await recordingDb.destroy()
    }

    expect(outcome).toBe('stale')
    const mutatedTables = new Set(
      statements.flatMap((statement) => {
        const match = /^\s*(?:insert\s+into|update|delete\s+from)\s+"?(\w+)"?/i.exec(statement)
        return match ? [match[1]] : []
      }),
    )
    expect([...mutatedTables].sort()).toEqual(['import_runs', 'source_status'])
    expect(await state()).toEqual(before)

    const lastRun = await db
      .selectFrom('import_runs')
      .select(['status'])
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow()
    expect(lastRun.status).toBe('stale')
    const sourceStatus = await db
      .selectFrom('source_status')
      .select(['status'])
      .where('source', '=', 'static_data')
      .executeTakeFirstOrThrow()
    expect(sourceStatus.status).toBe('stale')
  })

  it('allows mass-termination when deletionGuardMaxRatio explicitly overrides the default threshold', async () => {
    // The escape hatch for a deliberate, one-time reconciliation run (same
    // mechanism as disruptions-repository.ts's ImportBatchParams.deletionGuardMaxRatio) — this proves the
    // override actually lets the already-correct reconciliation/deletion
    // path run to completion instead of being blocked.
    const stops = Array.from({ length: 6 }, (_, i) =>
      stop(`${i}`, `Stop ${i}`, 48.2, 16.3 + i * 0.01),
    )
    await runImport({ stops, lineGeometries: [] })

    const outcome = await runImport({ stops: [], lineGeometries: [] }, 1)

    expect(outcome).toBe('success')
    const activeCount = await db
      .selectFrom('stops')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .where('deleted', '=', false)
      .executeTakeFirst()
    expect(Number(activeCount?.count)).toBe(0)
  })

  it('markStopsDeleted correctly deletes a very large id list', async () => {
    // The list is bound as one array parameter (`= ANY($1::int[])`). The
    // query must delete exactly the right rows at this scale, mixed in among
    // tens of thousands of ids that do not correspond to any row.
    const real = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        upsertStop(db, {
          externalId: `bulk-${i}`,
          name: `Bulk ${i}`,
          shortName: null,
          lat: 48.2,
          lon: 16.3 + i * 0.01,
        }),
      ),
    )
    const ids = [...real, ...Array.from({ length: 20_000 }, (_, i) => i + 1_000_000)]

    await markStopsDeleted(db, ids)

    const rows = await db
      .selectFrom('stops')
      .select(['id', 'deleted'])
      .where('id', 'in', real)
      .execute()
    expect(rows).toHaveLength(5)
    expect(rows.every((row) => row.deleted)).toBe(true)
  })

  it('reconciles a stop by coordinate when its external_id changes (upstream OBJECTID renumbering) instead of duplicating it and tripping the deletion guard', async () => {
    const stops = Array.from({ length: 6 }, (_, i) =>
      stop(`old-${i}`, `Stop ${i}`, 48.2, 16.3 + i * 0.01),
    )
    await runImport({ stops, lineGeometries: [] })

    // Same physical stops (identical coordinates/names), but every
    // external_id has shifted — mirrors a full OEFFHALTESTOGD OBJECTID
    // renumbering. Without coordinate reconciliation this would look like
    // 6 of 6 active stops disappearing and trip the deletion guard.
    const renumbered = Array.from({ length: 6 }, (_, i) =>
      stop(`new-${i}`, `Stop ${i}`, 48.2, 16.3 + i * 0.01),
    )
    const outcome = await runImport({ stops: renumbered, lineGeometries: [] })

    expect(outcome).toBe('success')

    const rows = await db.selectFrom('stops').selectAll().execute()
    expect(rows).toHaveLength(6)
    expect(rows.every((row) => !row.deleted)).toBe(true)
    expect(rows.map((row) => row.external_id).sort()).toEqual([
      'new-0',
      'new-1',
      'new-2',
      'new-3',
      'new-4',
      'new-5',
    ])
  })

  it('reconciles a multi-feature stop cluster sharing one coordinate and name through a full renumbering, without duplicating rows or tripping the deletion guard', async () => {
    // Mirrors the real OEFFHALTESTOGD "Lechnerstraße" example (3 WFS
    // features, one coordinate, one name) found in a live fetch on
    // 2026-09-06 — 44.7% of the real feed's stops sit on a coordinate
    // shared by more than one feature. Before this fix, an ambiguous
    // coordinate was excluded from reconciliation entirely, so all 3 rows
    // would read as "missing" plus 3 "new" inserts on every run.
    const cluster = ['old-0', 'old-1', 'old-2'].map((id) =>
      stop(id, 'Lechnerstraße', 48.19659, 16.404836),
    )
    await runImport({ stops: cluster, lineGeometries: [] })

    const renumbered = ['new-0', 'new-1', 'new-2'].map((id) =>
      stop(id, 'Lechnerstraße', 48.19659, 16.404836),
    )
    const outcome = await runImport({ stops: renumbered, lineGeometries: [] })

    expect(outcome).toBe('success')
    const rows = await db.selectFrom('stops').selectAll().execute()
    expect(rows).toHaveLength(3)
    expect(rows.every((row) => !row.deleted)).toBe(true)
    expect(rows.map((row) => row.external_id).sort()).toEqual(['new-0', 'new-1', 'new-2'])
  })

  it('matches a uniquely located stop by coordinate alone even when it is renamed in the same reload that reissues its id', async () => {
    // Caught by automated review: requiring (coordinate, name) to match
    // even for an unambiguous coordinate would misread a rename that
    // coincides with an OBJECTID reissue as a retirement plus insert.
    await runImport({ stops: [stop('100', 'Old Name', 48.2, 16.3)], lineGeometries: [] })
    const before = await db
      .selectFrom('stops')
      .select('id')
      .where('external_id', '=', '100')
      .executeTakeFirstOrThrow()

    const outcome = await runImport({
      stops: [stop('900', 'New Name', 48.2, 16.3)],
      lineGeometries: [],
    })

    expect(outcome).toBe('success')
    const rows = await db.selectFrom('stops').selectAll().execute()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.id).toBe(before.id)
    expect(rows[0]?.external_id).toBe('900')
    expect(rows[0]?.name).toBe('New Name')
    expect(rows[0]?.deleted).toBe(false)
  })

  it('keeps each stop row with its own coordinate when a renumbering swaps two external_ids', async () => {
    // Before: '1' at coordinate A, '2' at coordinate B.
    // After:  '2' at coordinate A, '1' at coordinate B — the physical
    // stops never moved, the upstream reload just traded their OBJECTIDs.
    // Matching external_id first would move each row onto the other stop's
    // coordinates; and since stops.external_id is UNIQUE, re-pointing one
    // row onto an id the other still holds aborts the whole transaction.
    await runImport({
      stops: [stop('1', 'Stop A', 48.2, 16.3, ['U1']), stop('2', 'Stop B', 48.21, 16.31, ['U2'])],
      lineGeometries: [],
    })

    const before = await db.selectFrom('stops').select(['id', 'external_id']).execute()
    const rowIdOfA = before.find((row) => row.external_id === '1')?.id
    const rowIdOfB = before.find((row) => row.external_id === '2')?.id
    expect(rowIdOfA).toBeDefined()
    expect(rowIdOfB).toBeDefined()

    const outcome = await runImport({
      stops: [stop('2', 'Stop A', 48.2, 16.3, ['U1']), stop('1', 'Stop B', 48.21, 16.31, ['U2'])],
      lineGeometries: [],
    })

    expect(outcome).toBe('success')

    const after = await db
      .selectFrom('stops')
      .select([
        'id',
        'external_id',
        'name',
        'deleted',
        sql<number>`ST_Y(geom)`.as('lat'),
        sql<number>`ST_X(geom)`.as('lon'),
      ])
      .execute()

    expect(after).toHaveLength(2)
    expect(after.every((row) => !row.deleted)).toBe(true)

    // The decisive assertion: the internal id — the one GET /v1/map
    // exposes and stop_lines references — stayed with its physical stop.
    const atCoordA = after.find((row) => Math.abs(row.lat - 48.2) < 1e-9)
    const atCoordB = after.find((row) => Math.abs(row.lat - 48.21) < 1e-9)
    expect(atCoordA?.id).toBe(rowIdOfA)
    expect(atCoordB?.id).toBe(rowIdOfB)
    expect(atCoordA?.external_id).toBe('2')
    expect(atCoordB?.external_id).toBe('1')
    expect(atCoordA?.name).toBe('Stop A')

    // ...and the line associations followed the physical stop with it.
    const linesOfA = await db
      .selectFrom('stop_lines')
      .innerJoin('lines', 'lines.id', 'stop_lines.line_id')
      .select('lines.name')
      .where('stop_lines.stop_id', '=', rowIdOfA!)
      .execute()
    expect(linesOfA.map((row) => row.name)).toEqual(['U1'])
  })

  it("reconciles a renumbering that reuses another stop's previous external_id", async () => {
    await runImport({
      stops: [stop('100', 'Stop A', 48.2, 16.3), stop('200', 'Stop B', 48.21, 16.31)],
      lineGeometries: [],
    })

    // '200' is reissued for the stop at coordinate A, while the stop that
    // used to be '200' comes back as '300'. The old code matched the
    // incoming '200' by external_id onto Stop B's row and dragged it to
    // Stop A's coordinates.
    const outcome = await runImport({
      stops: [stop('200', 'Stop A', 48.2, 16.3), stop('300', 'Stop B', 48.21, 16.31)],
      lineGeometries: [],
    })

    expect(outcome).toBe('success')

    const rows = await db
      .selectFrom('stops')
      .select(['external_id', 'name', 'deleted', sql<number>`ST_Y(geom)`.as('lat')])
      .execute()

    expect(rows).toHaveLength(2)
    expect(rows.every((row) => !row.deleted)).toBe(true)
    const byExternalId = new Map(rows.map((row) => [row.external_id, row]))
    expect(byExternalId.get('200')?.name).toBe('Stop A')
    expect(byExternalId.get('200')?.lat).toBeCloseTo(48.2, 9)
    expect(byExternalId.get('300')?.name).toBe('Stop B')
    expect(byExternalId.get('300')?.lat).toBeCloseTo(48.21, 9)
  })

  it('marks the source stale (not error) when the provider fails to fetch, leaving existing data untouched', async () => {
    await runImport({ stops: [stop('1', 'Stop A', 48.2, 16.3)], lineGeometries: [] })

    const outcome = await runImport(null)

    expect(outcome).toBe('stale')
    const stopCount = await db
      .selectFrom('stops')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .executeTakeFirst()
    expect(Number(stopCount?.count)).toBe(1)
  })
})

// A cron gap can skip several upstream reloads, so the next import sees a
// completely new OBJECTID set, and the one after that another. Stop
// identity must depend only on the pre-import snapshot, never on the
// immediately preceding id set (ADR-0011 Nachtraege, Nachtrag 2026-09-27).
describe('static data import — repeated OBJECTID renumbering across a cron gap', () => {
  function snapshot(prefix: string) {
    return [
      ...Array.from({ length: 10 }, (_, i) =>
        stop(`${prefix}-${i}`, `Stop ${i}`, 48.2, 16.3 + i * 0.01, ['U1']),
      ),
      // Multi-feature cluster (one coordinate, one name — "Lechnerstraße").
      stop(`${prefix}-cluster-1`, 'Cluster', 48.25, 16.45, ['77A']),
      stop(`${prefix}-cluster-2`, 'Cluster', 48.25, 16.45, ['N75']),
    ]
  }

  async function counts() {
    const all = await db.selectFrom('stops').select(['deleted']).execute()
    const lastRun = await db
      .selectFrom('import_runs')
      .select(['status', 'records_created', 'records_changed', 'records_skipped'])
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow()
    return { total: all.length, active: all.filter((r) => !r.deleted).length, lastRun }
  }

  it('keeps the same logical rows through A → B → C, with no new or missing stops', async () => {
    expect(await runImport({ stops: snapshot('a'), lineGeometries: [lineGeom('U1')] })).toBe(
      'success',
    )
    expect((await counts()).total).toBe(12)
    const rowIdsAfterA = (await db.selectFrom('stops').select(['id']).orderBy('id').execute()).map(
      (r) => r.id,
    )

    for (const prefix of ['b', 'c']) {
      const outcome = await runImport({ stops: snapshot(prefix), lineGeometries: [lineGeom('U1')] })

      expect(outcome).toBe('success')
      const { total, active, lastRun } = await counts()
      expect(total).toBe(12)
      expect(active).toBe(12)
      expect(lastRun.status).toBe('success')
      expect(lastRun.records_created).toBe(0)
      expect(lastRun.records_changed).toBe(12)
      expect(lastRun.records_skipped).toBe(0)
    }

    const rows = await db.selectFrom('stops').select(['id', 'external_id']).orderBy('id').execute()
    expect(rows.map((r) => r.id)).toEqual(rowIdsAfterA)
    expect(rows.every((r) => r.external_id.startsWith('c-'))).toBe(true)
  })
})

describe('static data import — partial WFS snapshot', () => {
  it('rejects a feed whose WFS metadata says it is only part of the result set, changing nothing', async () => {
    const stops = Array.from({ length: 6 }, (_, i) =>
      stop(`${i}`, `Stop ${i}`, 48.2, 16.3 + i * 0.01),
    )
    await runImport({ stops, lineGeometries: [] })

    const linesUrl = config.WL_STATIC_LINES_WFS_URL
    const stationsUrl = config.WL_STATIC_STATIONS_WFS_URL
    const onIncomplete = vi.fn()
    const provider = new WienerLinienStaticDataProvider(
      {
        linesWfsUrl: linesUrl,
        stationsWfsUrl: stationsUrl,
        connectTimeoutMs: config.HTTP_CONNECT_TIMEOUT_MS,
        totalTimeoutMs: config.HTTP_TOTAL_TIMEOUT_MS,
        maxBytes: config.HTTP_MAX_RESPONSE_BYTES,
        onIncomplete,
      },
      fakeFetch({
        [linesUrl]: jsonResponse({ type: 'FeatureCollection', features: [] }),
        // One page of a much larger result set: only the first stop.
        [stationsUrl]: jsonResponse({
          type: 'FeatureCollection',
          numberMatched: 6,
          numberReturned: 1,
          features: [
            {
              type: 'Feature',
              geometry: { type: 'Point', coordinates: [16.3, 48.2] },
              properties: { OBJECTID: 0, HTXT: 'Stop 0', HLINIEN: '' },
            },
          ],
        }),
      }),
    )

    const outcome = await runStaticDataImportJob({
      db,
      logger,
      provider,
      importRunRetentionDays: config.IMPORT_RUN_RETENTION_DAYS,
    })

    expect(outcome).toBe('stale')
    expect(onIncomplete).toHaveBeenCalledWith('stations', expect.any(String))
    const active = await db
      .selectFrom('stops')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .where('deleted', '=', false)
      .executeTakeFirst()
    expect(Number(active?.count)).toBe(6)
  })
})

describe('static data import — GET /v1/map', () => {
  it('returns stations + network GeoJSON with an ETag', async () => {
    await runImport({
      stops: [stop('1', 'Stop A', 48.2, 16.3, ['U1'])],
      lineGeometries: [lineGeom('U1')],
    })

    const app = createApp({ db, logger })
    const res = await app.request('/v1/map')

    expect(res.status).toBe(200)
    expect(res.headers.get('ETag')).toBeTruthy()
    const body = (await res.json()) as {
      data: {
        revision: string
        stations: { features: unknown[] }
        network: { features: unknown[] }
      }
    }
    expect(body.data.stations.features).toHaveLength(1)
    expect(body.data.network.features).toHaveLength(1)
  })

  it('returns 304 when If-None-Match matches the current revision', async () => {
    await runImport({
      stops: [stop('1', 'Stop A', 48.2, 16.3)],
      lineGeometries: [],
    })

    const app = createApp({ db, logger })
    const first = await app.request('/v1/map')
    const etag = first.headers.get('ETag')
    expect(etag).toBeTruthy()

    const second = await app.request('/v1/map', { headers: { 'If-None-Match': etag ?? '' } })
    expect(second.status).toBe(304)
  })

  it('GET /v1/context map_revision matches GET /v1/map ETag', async () => {
    await runImport({
      stops: [stop('1', 'Stop A', 48.2, 16.3)],
      lineGeometries: [],
    })

    const app = createApp({ db, logger })
    const mapRes = await app.request('/v1/map')
    const etag = mapRes.headers.get('ETag')

    const contextRes = await app.request('/v1/context')
    const contextBody = (await contextRes.json()) as { data: { map_revision: string | null } }

    expect(etag).toBe(`W/"${contextBody.data.map_revision}"`)
  })

  it('map_revision is null before any static import has ever run', async () => {
    const app = createApp({ db, logger })
    const res = await app.request('/v1/context')
    const body = (await res.json()) as { data: { map_revision: string | null } }
    expect(body.data.map_revision).toBeNull()
  })

  it('leaves map_revision unchanged when a later import is deletion-guard-blocked', async () => {
    const stops = Array.from({ length: 6 }, (_, i) =>
      stop(`${i}`, `Stop ${i}`, 48.2, 16.3 + i * 0.01),
    )
    await runImport({ stops, lineGeometries: [] })

    const app = createApp({ db, logger })
    const before = (await (await app.request('/v1/context')).json()) as {
      data: { map_revision: string | null }
    }
    expect(before.data.map_revision).not.toBeNull()

    const outcome = await runImport({ stops: [], lineGeometries: [] })
    expect(outcome).toBe('stale')

    const after = (await (await app.request('/v1/context')).json()) as {
      data: { map_revision: string | null }
    }
    expect(after.data.map_revision).toBe(before.data.map_revision)
  })

  it("leaves map_revision unchanged across a reimport that only renumbers every stop's external_id (OBJECTID reload) with no real content change", async () => {
    const stops = Array.from({ length: 6 }, (_, i) =>
      stop(`old-${i}`, `Stop ${i}`, 48.2, 16.3 + i * 0.01, ['U1']),
    )
    await runImport({ stops, lineGeometries: [lineGeom('U1')] })

    const app = createApp({ db, logger })
    const before = (await (await app.request('/v1/context')).json()) as {
      data: { map_revision: string | null }
    }
    expect(before.data.map_revision).not.toBeNull()

    // Same physical stops/lines, but every external_id has shifted — mirrors
    // a full OEFFHALTESTOGD OBJECTID renumbering with zero real content
    // change (ADR-0011 Nachtrag 3/4).
    const renumbered = Array.from({ length: 6 }, (_, i) =>
      stop(`new-${i}`, `Stop ${i}`, 48.2, 16.3 + i * 0.01, ['U1']),
    )
    const outcome = await runImport({ stops: renumbered, lineGeometries: [lineGeom('U1')] })
    expect(outcome).toBe('success')

    const after = (await (await app.request('/v1/context')).json()) as {
      data: { map_revision: string | null }
    }
    expect(after.data.map_revision).toBe(before.data.map_revision)
  })
})

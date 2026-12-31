// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { sql } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import pino from 'pino'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../../src/app/app.js'
import { findCurrentSlugByLegacyId } from '../../src/modules/disruptions/redirects-repository.js'
import type { LegacySource } from '../../src/modules/disruptions/legacy-migration/legacy-source.js'
import type {
  LegacyCategory,
  LegacyCategoryGroup,
  LegacyElevator,
  LegacyGroup,
  LegacyPlatformRow,
  LegacyTrafficInfo,
  LegacyUpdate,
} from '../../src/modules/disruptions/legacy-migration/legacy-types.js'
import { runLegacyMigration } from '../../src/modules/disruptions/legacy-migration/run-legacy-migration.js'
import type { LegacyMigrationSummary } from '../../src/modules/disruptions/legacy-migration/run-legacy-migration.js'
import { findOperatorBySlug } from '../../src/modules/operators/operators-repository.js'
import { startImportRun } from '../../src/modules/source-health/import-run.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { loadTestConfig } from './helpers/test-config.js'
import type { Kysely } from 'kysely'

/**
 * End-to-end coverage of the Phase 3 legacy-history migration
 * (modules/disruptions/legacy-migration/, jobs/migrate-legacy-history.ts —
 * see the Phase 3 migration plan) against a real Postgres. Only the legacy
 * MySQL source is faked (FakeLegacySource, an in-memory LegacySource) — the
 * fixture below mirrors every edge case found in the legacy data: a
 * redundant-content group, interleaved multi-member updates, an elevator
 * self-group, a reappeared wl_id, an orphaned group pointer, and platform
 * fan-out including an orphan platform row.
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
const logger = pino({ level: 'silent' })

const config = loadTestConfig()
let db: Kysely<DB>

const PROVIDER_ID = 'wiener-linien'
const T0 = new Date('2022-01-01T00:00:00.000Z')
const hours = (n: number): Date => new Date(T0.getTime() + n * 60 * 60_000)

interface Fixture {
  lines: Array<{ id: number; name: string }>
  categoryGroups: LegacyCategoryGroup[]
  categories: LegacyCategory[]
  groups: LegacyGroup[]
  trafficInfos: LegacyTrafficInfo[]
  groupLines: Array<{ groupId: number; lineId: number }>
  rawLines: Array<{ trafficInfoId: number; lineId: number }>
  updates: LegacyUpdate[]
  elevators: LegacyElevator[]
  platformRows: LegacyPlatformRow[]
}

function buildFixture(): Fixture {
  return {
    lines: [
      { id: 10, name: 'U1' },
      { id: 20, name: 'U4' },
    ],
    categoryGroups: [{ id: 1, name: 'Verkehr' }],
    categories: [
      { id: 3, groupId: 1, name: 'stoerung', title: 'Stoerung' },
      { id: -1, groupId: null, name: 'aufzug', title: 'Aufzugsservice' },
    ],
    groups: [
      { id: 100, category: 3, deleted: false, timestampDeleted: null },
      { id: 200, category: 3, deleted: true, timestampDeleted: hours(2) },
    ],
    trafficInfos: [
      // Group 100: three members with byte-identical content -> one version.
      {
        id: 1001,
        wlId: 'wl-a',
        timestampCreated: hours(0),
        timestampDeleted: null,
        deleted: false,
        category: 3,
        priority: 1,
        owner: 'WL',
        title: 'U1 Stoerung',
        description: 'Text A',
        startTime: hours(1),
        endTime: null,
        resumeTime: null,
        group: 100,
      },
      {
        id: 1002,
        wlId: 'wl-b',
        timestampCreated: new Date(hours(0).getTime() + 10 * 60_000),
        timestampDeleted: null,
        deleted: false,
        category: 3,
        priority: 1,
        owner: 'WL',
        title: 'U1 Stoerung',
        description: 'Text A',
        startTime: hours(1),
        endTime: null,
        resumeTime: null,
        group: 100,
      },
      {
        id: 1003,
        wlId: 'wl-c',
        timestampCreated: new Date(hours(0).getTime() + 20 * 60_000),
        timestampDeleted: null,
        deleted: false,
        category: 3,
        priority: 1,
        owner: 'WL',
        title: 'U1 Stoerung',
        description: 'Text A',
        startTime: hours(1),
        endTime: null,
        resumeTime: null,
        group: 100,
      },
      // Group 200: two members, one gets an update, group later deleted.
      {
        id: 2001,
        wlId: 'wl-d',
        timestampCreated: hours(1),
        timestampDeleted: hours(2),
        deleted: true,
        category: 3,
        priority: null,
        owner: null,
        title: 'U4 Stoerung',
        description: 'Start U4',
        startTime: null,
        endTime: null,
        resumeTime: null,
        group: 200,
      },
      {
        id: 2002,
        wlId: 'wl-e',
        timestampCreated: new Date(hours(1).getTime() + 10 * 60_000),
        timestampDeleted: hours(2),
        deleted: true,
        category: 3,
        priority: null,
        owner: null,
        title: 'U4 Stoerung',
        description: 'Start U4',
        startTime: null,
        endTime: null,
        resumeTime: null,
        group: 200,
      },
      // Standalone: elevator self-group (category -1).
      {
        id: 3001,
        wlId: 'aufzug-A',
        timestampCreated: hours(3),
        timestampDeleted: null,
        deleted: false,
        category: -1,
        priority: null,
        owner: null,
        title: 'Aufzug ausser Betrieb',
        description: 'Defekt',
        startTime: null,
        endTime: null,
        resumeTime: null,
        group: null,
      },
      // Standalone: reappeared wl_id, two separate "lives".
      {
        id: 4001,
        wlId: 'wl-repeat',
        timestampCreated: hours(4),
        timestampDeleted: hours(5),
        deleted: true,
        category: 3,
        priority: null,
        owner: null,
        title: 'Altes Leben',
        description: 'Alt',
        startTime: null,
        endTime: null,
        resumeTime: null,
        group: null,
      },
      {
        id: 4002,
        wlId: 'wl-repeat',
        timestampCreated: hours(6),
        timestampDeleted: null,
        deleted: false,
        category: 3,
        priority: null,
        owner: null,
        title: 'Neues Leben',
        description: 'Neu',
        startTime: null,
        endTime: null,
        resumeTime: null,
        group: null,
      },
      // Standalone: orphaned group pointer (group 999 does not exist).
      {
        id: 5001,
        wlId: 'wl-orphan',
        timestampCreated: hours(7),
        timestampDeleted: null,
        deleted: false,
        category: 3,
        priority: null,
        owner: null,
        title: 'Verwaist',
        description: 'Verwaister Text',
        startTime: null,
        endTime: null,
        resumeTime: null,
        group: 999,
      },
    ],
    groupLines: [
      { groupId: 100, lineId: 10 },
      { groupId: 200, lineId: 20 },
    ],
    rawLines: [],
    updates: [{ id: 9001, trafficInfoId: 2001, timestamp: hours(1.5), description: 'Update U4' }],
    elevators: [
      {
        trafficInfoId: 3001,
        reason: 'Defekt',
        location: 'Bahnsteig',
        station: 'Karlsplatz',
        status: 'ausser Betrieb',
        towards: null,
      },
    ],
    platformRows: [
      { trafficInfoId: 1001, wlPlatformId: 50 },
      { trafficInfoId: 1001, wlPlatformId: 51 },
      { trafficInfoId: 3001, wlPlatformId: 52 },
      // Orphan: 9999 was never migrated as any disruption -> must be skipped.
      { trafficInfoId: 9999, wlPlatformId: 53 },
    ],
  }
}

class FakeLegacySource implements LegacySource {
  constructor(private readonly fixture: Fixture) {}

  async loadLineNames(): Promise<Map<number, string>> {
    return new Map(this.fixture.lines.map((l) => [l.id, l.name]))
  }

  async loadCategories(): Promise<{ groups: LegacyCategoryGroup[]; categories: LegacyCategory[] }> {
    return { groups: this.fixture.categoryGroups, categories: this.fixture.categories }
  }

  async *streamGroups(batchSize: number): AsyncIterable<LegacyGroup[]> {
    const withRealMembers = this.fixture.groups.filter((g) =>
      this.fixture.trafficInfos.some(
        (ti) => ti.group === g.id && ![-1, 13296].includes(ti.category),
      ),
    )
    for (let i = 0; i < withRealMembers.length; i += batchSize) {
      yield withRealMembers.slice(i, i + batchSize)
    }
  }

  async fetchGroupMembers(groupId: number): Promise<LegacyTrafficInfo[]> {
    return this.fixture.trafficInfos.filter(
      (ti) => ti.group === groupId && ![-1, 13296].includes(ti.category),
    )
  }

  async fetchGroupLineIds(groupId: number): Promise<number[]> {
    return this.fixture.groupLines.filter((gl) => gl.groupId === groupId).map((gl) => gl.lineId)
  }

  async *streamStandaloneRawRows(batchSize: number): AsyncIterable<LegacyTrafficInfo[]> {
    const groupIds = new Set(this.fixture.groups.map((g) => g.id))
    const standalone = this.fixture.trafficInfos.filter(
      (ti) => [-1, 13296].includes(ti.category) || ti.group === null || !groupIds.has(ti.group),
    )
    for (let i = 0; i < standalone.length; i += batchSize) {
      yield standalone.slice(i, i + batchSize)
    }
  }

  async fetchRawLineIds(trafficInfoIds: number[]): Promise<Map<number, number[]>> {
    const result = new Map<number, number[]>()
    for (const rl of this.fixture.rawLines) {
      if (trafficInfoIds.includes(rl.trafficInfoId)) {
        const list = result.get(rl.trafficInfoId) ?? []
        list.push(rl.lineId)
        result.set(rl.trafficInfoId, list)
      }
    }
    return result
  }

  async fetchUpdates(trafficInfoIds: number[]): Promise<LegacyUpdate[]> {
    return this.fixture.updates.filter((u) => trafficInfoIds.includes(u.trafficInfoId))
  }

  async fetchElevators(trafficInfoIds: number[]): Promise<Map<number, LegacyElevator>> {
    const result = new Map<number, LegacyElevator>()
    for (const e of this.fixture.elevators) {
      if (trafficInfoIds.includes(e.trafficInfoId)) {
        result.set(e.trafficInfoId, e)
      }
    }
    return result
  }

  async *streamPlatformRows(chunkSize: number): AsyncIterable<LegacyPlatformRow[]> {
    for (let i = 0; i < this.fixture.platformRows.length; i += chunkSize) {
      yield this.fixture.platformRows.slice(i, i + chunkSize)
    }
  }
}

async function runMigration(): Promise<LegacyMigrationSummary> {
  const operator = await findOperatorBySlug(db, 'wiener-linien')
  if (!operator) {
    throw new Error('wiener-linien operator not seeded')
  }
  const importRunId = await startImportRun(db, {
    providerId: PROVIDER_ID,
    source: 'legacy_migration',
    triggeredBy: 'test',
  })
  return runLegacyMigration({
    db,
    logger,
    source: new FakeLegacySource(buildFixture()),
    providerId: PROVIDER_ID,
    operatorId: operator.id,
    mediaUrlPrefix: null,
    disruptionBatchSize: 500,
    platformChunkSize: 500,
    importRunId,
  })
}

async function disruptionIdForLegacyId(legacyId: string): Promise<number> {
  const row = await db
    .selectFrom('disruption_redirects')
    .select('disruption_id')
    .where('legacy_id', '=', legacyId)
    .executeTakeFirstOrThrow()
  return row.disruption_id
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
  await sql`TRUNCATE TABLE disruptions, external_references, import_runs, source_status RESTART IDENTITY CASCADE`.execute(
    db,
  )
})

describe('legacy history migration', () => {
  it('collapses a redundant-content group into one disruption with one version', async () => {
    await runMigration()

    const disruptionId = await disruptionIdForLegacyId('1001')
    const disruption = await db
      .selectFrom('disruptions')
      .selectAll()
      .where('id', '=', disruptionId)
      .executeTakeFirstOrThrow()
    const versions = await db
      .selectFrom('disruption_versions')
      .selectAll()
      .where('disruption_id', '=', disruptionId)
      .execute()

    expect(versions).toHaveLength(1)
    expect(disruption.status).toBe('active')
    expect(new Date(disruption.first_seen_at).toISOString()).toBe(hours(0).toISOString())
    // Every member of group 100 redirects to the same disruption.
    expect(await disruptionIdForLegacyId('1002')).toBe(disruptionId)
    expect(await disruptionIdForLegacyId('1003')).toBe(disruptionId)
  })

  it('reconstructs an interleaved multi-member update timeline and appends a final deleted version', async () => {
    await runMigration()

    const disruptionId = await disruptionIdForLegacyId('2001')
    const disruption = await db
      .selectFrom('disruptions')
      .selectAll()
      .where('id', '=', disruptionId)
      .executeTakeFirstOrThrow()
    const versions = await db
      .selectFrom('disruption_versions')
      .selectAll()
      .where('disruption_id', '=', disruptionId)
      .orderBy('version_no')
      .execute()

    // Start U4 (2001) + Start U4 (2002, collapses away) + Update U4 (9001), then a
    // deleted tail carrying forward the last active content ('Update U4').
    expect(versions).toHaveLength(3)
    expect(versions.map((v) => v.description)).toEqual(['Start U4', 'Update U4', 'Update U4'])
    expect(versions[2]?.status).toBe('deleted')
    expect(new Date(versions[2]!.valid_from).toISOString()).toBe(hours(2).toISOString())
    expect(disruption.status).toBe('deleted')
    expect(new Date(disruption.deleted_at!).toISOString()).toBe(hours(2).toISOString())
  })

  it('carries elevator attributes from a self-grouped category -1 entry into kind_meta', async () => {
    await runMigration()

    const disruptionId = await disruptionIdForLegacyId('3001')
    const disruption = await db
      .selectFrom('disruptions')
      .selectAll()
      .where('id', '=', disruptionId)
      .executeTakeFirstOrThrow()
    const impacts = await db
      .selectFrom('disruption_impacts')
      .selectAll()
      .where('disruption_id', '=', disruptionId)
      .execute()

    expect(disruption.kind).toBe('elevator')
    expect(impacts).toHaveLength(1)
    expect(impacts[0]?.precision).toBe('unknown')
    // Note: node-postgres auto-parses jsonb columns on read (unlike on
    // write, where Kysely/pg require an explicit JSON.stringify — see
    // platform/database/types.ts's module doc) — kind_meta therefore comes
    // back as an already-parsed object here, not a JSON string.
    expect(impacts[0]?.kind_meta).toEqual({
      reason: 'Defekt',
      location: 'Bahnsteig',
      station: 'Karlsplatz',
      status: 'ausser Betrieb',
      towards: null,
    })
  })

  it('splits a reappeared wl_id into two disruptions with distinct redirects and no external_reference collision', async () => {
    await runMigration()

    const oldId = await disruptionIdForLegacyId('4001')
    const newId = await disruptionIdForLegacyId('4002')
    expect(oldId).not.toBe(newId)

    const oldDisruption = await db
      .selectFrom('disruptions')
      .selectAll()
      .where('id', '=', oldId)
      .executeTakeFirstOrThrow()
    const newDisruption = await db
      .selectFrom('disruptions')
      .selectAll()
      .where('id', '=', newId)
      .executeTakeFirstOrThrow()
    expect(oldDisruption.status).toBe('deleted')
    expect(newDisruption.status).toBe('active')

    const wlIdRefs = await db
      .selectFrom('external_references')
      .selectAll()
      .where('entity_type', '=', 'disruption')
      .where('provider_id', '=', PROVIDER_ID)
      .where('external_id', '=', 'wl-repeat')
      .execute()

    expect(wlIdRefs).toHaveLength(1)
    expect(wlIdRefs[0]?.entity_id).toBe(newId)
  })

  it('migrates an orphaned-group traffic_info row as its own standalone disruption', async () => {
    await runMigration()

    const disruptionId = await disruptionIdForLegacyId('5001')
    const disruption = await db
      .selectFrom('disruptions')
      .selectAll()
      .where('id', '=', disruptionId)
      .executeTakeFirstOrThrow()

    expect(disruption.title).toBe('Verwaist')
  })

  it('archives platform fan-out at the disruption grain, skipping rows for un-migrated traffic_info ids', async () => {
    await runMigration()

    const group100Id = await disruptionIdForLegacyId('1001')
    const elevatorId = await disruptionIdForLegacyId('3001')

    const group100Platforms = await db
      .selectFrom('legacy_disruption_platforms')
      .select('wl_platform_id')
      .where('disruption_id', '=', group100Id)
      .orderBy('wl_platform_id')
      .execute()
    expect(group100Platforms.map((r) => r.wl_platform_id)).toEqual([50, 51])

    const elevatorPlatforms = await db
      .selectFrom('legacy_disruption_platforms')
      .select('wl_platform_id')
      .where('disruption_id', '=', elevatorId)
      .execute()
    expect(elevatorPlatforms.map((r) => r.wl_platform_id)).toEqual([52])

    const orphanRow = await db
      .selectFrom('legacy_disruption_platforms')
      .selectAll()
      .where('wl_platform_id', '=', 53)
      .execute()
    expect(orphanRow).toHaveLength(0)
  })

  it('is idempotent: a second run migrates nothing new and leaves row counts unchanged', async () => {
    const first = await runMigration()
    expect(first.groupsMigrated).toBe(2)
    expect(first.standaloneMigrated).toBe(4)

    const countBefore = await db
      .selectFrom('disruptions')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .executeTakeFirst()
    const versionsBefore = await db
      .selectFrom('disruption_versions')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .executeTakeFirst()
    const platformsBefore = await db
      .selectFrom('legacy_disruption_platforms')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .executeTakeFirst()

    const second = await runMigration()
    expect(second.groupsMigrated).toBe(0)
    expect(second.standaloneMigrated).toBe(0)
    expect(second.groupsSkipped).toBe(2)
    expect(second.standaloneSkipped).toBe(4)

    const countAfter = await db
      .selectFrom('disruptions')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .executeTakeFirst()
    const versionsAfter = await db
      .selectFrom('disruption_versions')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .executeTakeFirst()
    const platformsAfter = await db
      .selectFrom('legacy_disruption_platforms')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .executeTakeFirst()

    expect(countAfter?.count).toBe(countBefore?.count)
    expect(versionsAfter?.count).toBe(versionsBefore?.count)
    expect(platformsAfter?.count).toBe(platformsBefore?.count)
  })

  it("301-redirects a raw legacy id to the migrated disruption's current slug via the API", async () => {
    await runMigration()

    const disruptionId = await disruptionIdForLegacyId('1001')
    const slug = await findCurrentSlugByLegacyId(db, '1001')
    const disruption = await db
      .selectFrom('disruptions')
      .select('public_id')
      .where('id', '=', disruptionId)
      .executeTakeFirstOrThrow()
    expect(slug).toBe(disruption.public_id)

    const app = createApp({ db, logger })
    const res = await app.request('/v1/disruptions/1001', { redirect: 'manual' })
    expect(res.status).toBe(301)
    expect(res.headers.get('location')).toBe(`/v1/disruptions/${disruption.public_id}`)
  })
})

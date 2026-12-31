// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'
import type { Logger } from 'pino'

import { upsertCategories, upsertCategoryGroups } from '../categories-repository.js'
import type { DB } from '../../../platform/database/types.js'
import { listModes } from '../../lines/lines-repository.js'
import {
  createLineIdResolver,
  findAlreadyMigratedSyntheticKeys,
  insertLegacyPlatformsBatch,
  resolveDisruptionIdsByLegacyId,
  writeMigratedDisruption,
} from './legacy-migration-repository.js'
import type { MigratedMember } from './legacy-migration-repository.js'
import { mapToDisruptionSpec } from './map-disruption.js'
import type { LegacySource } from './legacy-source.js'
import type { LegacyTrafficInfo } from './legacy-types.js'
import type { ElevatorAttributes } from '../provider.js'
import { reconstructVersionTimeline } from './version-timeline.js'

/**
 * Orchestrates the one-time legacy history migration (jobs/migrate-legacy-
 * history.ts): Pass 0 seeds categories, Pass 1 migrates every disruption
 * (grouped `traffic_info_group`s, then standalone `traffic_info` rows) with
 * real historical timestamps, Pass 2 archives the `traffic_info_platform`
 * fan-out into the dormant `legacy_disruption_platforms` table. See the
 * Phase 3 migration plan for the full mapping-decision rationale.
 *
 * Deliberately pure orchestration (ADR-0002 point 4, mirroring
 * jobs/run-wiener-linien-import.ts): no SQL of its own beyond what
 * legacy-source.ts / legacy-migration-repository.ts already encapsulate.
 */

export interface RunLegacyMigrationParams {
  db: Kysely<DB>
  logger: Logger
  source: LegacySource
  providerId: string
  operatorId: number
  mediaUrlPrefix: string | null
  disruptionBatchSize: number
  platformChunkSize: number
  importRunId: number
}

export interface LegacyMigrationSummary {
  groupsMigrated: number
  groupsSkipped: number
  standaloneMigrated: number
  standaloneSkipped: number
  platformRowsInserted: number
}

function earliest(dates: Date[]): Date {
  return dates.reduce((min, d) => (d.getTime() < min.getTime() ? d : min))
}

function toMigratedMembers(rows: LegacyTrafficInfo[]): MigratedMember[] {
  return rows.map((row) => ({ trafficInfoId: row.id, wlId: row.wlId, deleted: row.deleted }))
}

async function migrateOne(
  params: RunLegacyMigrationParams,
  resolveLineId: (name: string) => Promise<number>,
  lineNamesById: Map<number, string>,
  syntheticKey: string,
  categoryId: number,
  members: LegacyTrafficInfo[],
  lineIds: number[],
  deletedAt: Date | null,
): Promise<void> {
  const memberIds = members.map((m) => m.id)
  const [updates, elevators] = await Promise.all([
    params.source.fetchUpdates(memberIds),
    params.source.fetchElevators(memberIds),
  ])

  const states = reconstructVersionTimeline({
    categoryId,
    members: members.map((m) => ({
      trafficInfoId: m.id,
      timestampCreated: m.timestampCreated,
      title: m.title,
      descriptionHtml: m.description,
      startTime: m.startTime,
      endTime: m.endTime,
      resumeTime: m.resumeTime,
    })),
    updates: updates.map((u) => ({
      updateId: u.id,
      trafficInfoId: u.trafficInfoId,
      timestamp: u.timestamp,
      descriptionHtml: u.description,
    })),
    deletedAt,
    mediaUrlPrefix: params.mediaUrlPrefix,
  })

  const lineNames = lineIds
    .map((id) => lineNamesById.get(id))
    .filter((name): name is string => name !== undefined)

  const elevatorAttributesById = new Map<number, ElevatorAttributes>(
    [...elevators.entries()].map(([trafficInfoId, e]) => [
      trafficInfoId,
      {
        reason: e.reason,
        location: e.location,
        station: e.station,
        status: e.status,
        towards: e.towards,
      },
    ]),
  )

  const spec = mapToDisruptionSpec({
    categoryId,
    finalState: states[states.length - 1]!,
    members: members.map((m) => ({
      trafficInfoId: m.id,
      timestampCreated: m.timestampCreated,
      priority: m.priority,
      owner: m.owner,
    })),
    lineNames,
    elevatorByTrafficInfoId: elevatorAttributesById,
  })

  // Resolved once per distinct name and cached for the whole run (see
  // createLineIdResolver's doc) — this replaces what used to be a fresh
  // upsert-and-round-trip per line name per disruption.
  const pgLineIds = await Promise.all(spec.slugContext.lineNames.map(resolveLineId))

  await writeMigratedDisruption(params.db, {
    syntheticKey,
    providerId: params.providerId,
    operatorId: params.operatorId,
    categoryId,
    lineIds: pgLineIds,
    spec,
    states,
    members: toMigratedMembers(members),
    firstSeenAt: earliest(members.map((m) => m.timestampCreated)),
    importRunId: params.importRunId,
  })
}

async function runPass0(params: RunLegacyMigrationParams): Promise<void> {
  const { groups, categories } = await params.source.loadCategories()
  await upsertCategoryGroups(
    params.db,
    groups.map((g) => ({ id: g.id, name: g.name })),
  )
  await upsertCategories(
    params.db,
    categories.map((c) => ({ id: c.id, groupId: c.groupId, name: c.name, title: c.title })),
  )
}

async function runPass1Groups(
  params: RunLegacyMigrationParams,
  resolveLineId: (name: string) => Promise<number>,
  lineNamesById: Map<number, string>,
): Promise<{ migrated: number; skipped: number }> {
  let migrated = 0
  let skipped = 0
  const startedAt = Date.now()

  for await (const page of params.source.streamGroups(params.disruptionBatchSize)) {
    const keys = page.map((g) => `group:${g.id}`)
    const alreadyMigrated = await findAlreadyMigratedSyntheticKeys(
      params.db,
      params.providerId,
      keys,
    )

    for (const group of page) {
      const syntheticKey = `group:${group.id}`
      if (alreadyMigrated.has(syntheticKey)) {
        skipped++
        continue
      }

      const [members, lineIds] = await Promise.all([
        params.source.fetchGroupMembers(group.id),
        params.source.fetchGroupLineIds(group.id),
      ])
      if (members.length === 0) {
        // streamGroups() already filters to groups with >=1 real member, but
        // a member could theoretically be removed between the count check
        // and this fetch under concurrent legacy writes — skip defensively
        // rather than crash on an empty timeline.
        params.logger.warn(
          { groupId: group.id },
          'legacy group has no members at fetch time, skipping',
        )
        skipped++
        continue
      }

      await migrateOne(
        params,
        resolveLineId,
        lineNamesById,
        syntheticKey,
        group.category,
        members,
        lineIds,
        group.deleted ? group.timestampDeleted : null,
      )
      migrated++
    }

    // Progress is otherwise invisible for a run spanning hours: this is a
    // one-time CLI job (never surfaced via GET /v1/disruptions, since
    // migrated history is overwhelmingly status='deleted' — see the job's
    // module doc), so watching the log is the only signal.
    const lastId = page[page.length - 1]?.id
    const elapsedSec = (Date.now() - startedAt) / 1000
    params.logger.info(
      { migrated, skipped, lastGroupId: lastId, ratePerSec: Math.round(migrated / elapsedSec) },
      'legacy migration: grouped disruptions progress',
    )
  }

  return { migrated, skipped }
}

async function runPass1Standalone(
  params: RunLegacyMigrationParams,
  resolveLineId: (name: string) => Promise<number>,
  lineNamesById: Map<number, string>,
): Promise<{ migrated: number; skipped: number }> {
  let migrated = 0
  let skipped = 0
  const startedAt = Date.now()

  for await (const page of params.source.streamStandaloneRawRows(params.disruptionBatchSize)) {
    const keys = page.map((row) => `raw:${row.id}`)
    const alreadyMigrated = await findAlreadyMigratedSyntheticKeys(
      params.db,
      params.providerId,
      keys,
    )
    const rowIds = page.map((row) => row.id)
    const lineIdsByRow = await params.source.fetchRawLineIds(rowIds)

    for (const row of page) {
      const syntheticKey = `raw:${row.id}`
      if (alreadyMigrated.has(syntheticKey)) {
        skipped++
        continue
      }

      await migrateOne(
        params,
        resolveLineId,
        lineNamesById,
        syntheticKey,
        row.category,
        [row],
        lineIdsByRow.get(row.id) ?? [],
        row.deleted ? row.timestampDeleted : null,
      )
      migrated++
    }

    const lastId = page[page.length - 1]?.id
    const elapsedSec = (Date.now() - startedAt) / 1000
    params.logger.info(
      { migrated, skipped, lastRawId: lastId, ratePerSec: Math.round(migrated / elapsedSec) },
      'legacy migration: standalone disruptions progress',
    )
  }

  return { migrated, skipped }
}

async function runPass2(params: RunLegacyMigrationParams): Promise<number> {
  let inserted = 0
  const startedAt = Date.now()

  for await (const chunk of params.source.streamPlatformRows(params.platformChunkSize)) {
    const legacyIds = [...new Set(chunk.map((row) => String(row.trafficInfoId)))]
    const disruptionIdByLegacyId = await resolveDisruptionIdsByLegacyId(params.db, legacyIds)

    const rows = chunk
      .map((row) => {
        const disruptionId = disruptionIdByLegacyId.get(String(row.trafficInfoId))
        return disruptionId ? { disruptionId, wlPlatformId: row.wlPlatformId } : null
      })
      .filter((row): row is { disruptionId: number; wlPlatformId: number } => row !== null)

    await insertLegacyPlatformsBatch(params.db, rows)
    inserted += rows.length

    const lastRow = chunk[chunk.length - 1]
    const elapsedSec = (Date.now() - startedAt) / 1000
    params.logger.info(
      {
        inserted,
        lastTrafficInfoId: lastRow?.trafficInfoId,
        ratePerSec: Math.round(inserted / elapsedSec),
      },
      'legacy migration: platform archive progress',
    )
  }

  return inserted
}

export async function runLegacyMigration(
  params: RunLegacyMigrationParams,
): Promise<LegacyMigrationSummary> {
  await runPass0(params)

  const [modes, lineNamesById] = await Promise.all([
    listModes(params.db),
    params.source.loadLineNames(),
  ])
  // One resolver per run, shared by both Pass 1 passes — see
  // createLineIdResolver's doc for why this replaces per-disruption
  // per-line-name upserts.
  const resolveLineId = createLineIdResolver(params.db, params.operatorId, modes)

  const groupsResult = await runPass1Groups(params, resolveLineId, lineNamesById)
  params.logger.info(groupsResult, 'legacy migration: grouped disruptions pass complete')

  const standaloneResult = await runPass1Standalone(params, resolveLineId, lineNamesById)
  params.logger.info(standaloneResult, 'legacy migration: standalone disruptions pass complete')

  const platformRowsInserted = await runPass2(params)
  params.logger.info({ platformRowsInserted }, 'legacy migration: platform archive pass complete')

  return {
    groupsMigrated: groupsResult.migrated,
    groupsSkipped: groupsResult.skipped,
    standaloneMigrated: standaloneResult.migrated,
    standaloneSkipped: standaloneResult.skipped,
    platformRowsInserted,
  }
}

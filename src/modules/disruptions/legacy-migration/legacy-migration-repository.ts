// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely, Transaction } from 'kysely'

import { buildSlugBase, resolveSlugCollision } from '../domain/slug.js'
import type { DB } from '../../../platform/database/types.js'
import { upsertLineByName } from '../../lines/lines-repository.js'
import type { ModeRow } from '../../lines/lines-repository.js'
import { classifyLineMode } from '../../lines/mode-classifier.js'
import type { MappedDisruptionSpec } from './map-disruption.js'
import type { VersionState } from './version-timeline.js'

/**
 * Dedicated, migration-only write path for the one-time legacy history
 * migration (jobs/migrate-legacy-history.ts). Deliberately separate from
 * modules/disruptions/disruptions-repository.ts's `importDisruptionsBatch()`
 * — that function is built for small periodic live-feed diffs (a single
 * transaction per batch, `first_seen_at`/`last_changed_at`/version
 * `valid_from` always falling to `now()`), neither of which fits a
 * ~450k-disruption historical backfill that must preserve real historical
 * timestamps (see the Phase 3 migration plan). `importDisruptionsBatch()` is
 * intentionally left untouched.
 *
 * One transaction per disruption (see writeMigratedDisruption) — for a
 * one-time job this is simpler and safer than large multi-disruption
 * transactions, and it is what makes the external_references resume marker
 * (see findAlreadyMigratedSyntheticKeys) correctly granular.
 */

export interface MigratedMember {
  trafficInfoId: number
  wlId: string
  deleted: boolean
}

export interface WriteMigratedDisruptionParams {
  /** Resume/idempotency marker — 'group:{id}' or 'raw:{id}' (see run-legacy-migration.ts). */
  syntheticKey: string
  providerId: string
  operatorId: number
  categoryId: number
  /** Already resolved via createLineIdResolver — never re-resolved here. */
  lineIds: number[]
  spec: MappedDisruptionSpec
  /** Reconstructed content timeline (version-timeline.ts), non-empty. */
  states: VersionState[]
  /** Every raw traffic_info life that rolled into this disruption — drives disruption_redirects and active wl_id external_references. */
  members: MigratedMember[]
  /** Earliest member's timestamp_created. */
  firstSeenAt: Date
  importRunId: number
}

async function generateUniqueSlug(
  trx: Transaction<DB>,
  slugContext: { lineNames: string[]; title: string; startTimeSeconds: number | null },
): Promise<string> {
  const base = buildSlugBase(slugContext)
  const existing = await trx
    .selectFrom('disruptions')
    .select('public_id')
    .where('public_id', 'like', `${base}%`)
    .execute()
  const taken = new Set(existing.map((row) => row.public_id))
  return resolveSlugCollision(base, (candidate) => taken.has(candidate))
}

/**
 * Memoized `lines.id` resolver for the migration's write path — created
 * once per run (runLegacyMigration) and shared across every migrated
 * disruption, instead of the read-modify-write per-line-name-per-disruption
 * round trip this replaces. Lazy (resolves on first use, not upfront): the
 * legacy `line` table has only ~316 rows, but eagerly upserting all of them
 * would create `lines` rows for names no disruption ever actually
 * references — a real, avoidable difference from today's data. Memoizing
 * lazily instead keeps the resulting `lines` table identical to what an
 * unoptimized run would produce, just without the redundant round trips
 * (see the Phase 3 migration plan's runtime findings).
 *
 * Runs against `db` directly (not a per-disruption transaction) — safe
 * because `upsertLineByName` is idempotent and a pure function of
 * (operatorId, name, modeId); a `lines` row surviving a later-rolled-back
 * disruption transaction is harmless and matches the live import path's
 * existing behavior (modules/disruptions/disruptions-repository.ts already
 * upserts lines outside of any per-disruption boundary).
 */
export function createLineIdResolver(
  db: Kysely<DB>,
  operatorId: number,
  modes: ModeRow[],
): (name: string) => Promise<number> {
  const cache = new Map<string, number>()
  return async (name: string): Promise<number> => {
    const cached = cache.get(name)
    if (cached !== undefined) {
      return cached
    }
    const modeId = classifyLineMode(name, modes)
    const id = await upsertLineByName(db, operatorId, name, modeId)
    cache.set(name, id)
    return id
  }
}

/** Insert-only sibling of disruptions-repository.ts's replaceImpacts — always a fresh disruption, nothing to delete first. */
async function insertImpacts(
  trx: Transaction<DB>,
  disruptionId: number,
  lineIds: number[],
  kindMeta: MappedDisruptionSpec['kindMeta'],
): Promise<void> {
  const kindMetaJson = kindMeta ? JSON.stringify(kindMeta) : null

  if (lineIds.length > 0) {
    await trx
      .insertInto('disruption_impacts')
      .values(
        lineIds.map((lineId, index) => ({
          disruption_id: disruptionId,
          line_id: lineId,
          precision: 'line' as const,
          sort_order: index,
          kind_meta: kindMetaJson,
        })),
      )
      .execute()
  } else if (kindMeta) {
    await trx
      .insertInto('disruption_impacts')
      .values({
        disruption_id: disruptionId,
        line_id: null,
        precision: 'unknown',
        sort_order: 0,
        kind_meta: kindMetaJson,
      })
      .execute()
  }
}

async function insertVersions(
  trx: Transaction<DB>,
  disruptionId: number,
  states: VersionState[],
  importRunId: number,
): Promise<void> {
  await trx
    .insertInto('disruption_versions')
    .values(
      states.map((state, index) => ({
        disruption_id: disruptionId,
        version_no: index + 1,
        content_hash: state.contentHash,
        valid_from: state.timestamp,
        valid_to: states[index + 1]?.timestamp ?? null,
        title: state.title,
        description: state.description,
        description_html: state.descriptionHtml,
        status: state.status,
        start_time: state.startTime,
        end_time: state.endTime,
        resume_time: state.resumeTime,
        import_run_id: importRunId,
      })),
    )
    .execute()
}

async function upsertExternalReference(
  trx: Transaction<DB>,
  entityId: number,
  providerId: string,
  externalId: string,
  firstSeenAt: Date,
  lastSeenAt: Date,
): Promise<void> {
  await trx
    .insertInto('external_references')
    .values({
      entity_type: 'disruption',
      entity_id: entityId,
      provider_id: providerId,
      external_id: externalId,
      first_seen_at: firstSeenAt,
      last_seen_at: lastSeenAt,
    })
    .onConflict((oc) =>
      oc
        .columns(['entity_type', 'provider_id', 'external_id'])
        .where('retired_at', 'is', null)
        .doUpdateSet({
          entity_id: entityId,
          last_seen_at: lastSeenAt,
        }),
    )
    .execute()
}

/**
 * Writes one fully-reconstructed legacy disruption with real historical
 * timestamps throughout — the one thing `importDisruptionsBatch()` cannot
 * do (see module doc). Idempotent per synthetic key (see
 * findAlreadyMigratedSyntheticKeys — callers should skip already-migrated
 * keys, but a retried transaction on the same key is still safe: the
 * synthetic marker and redirects are upserted, and this function does not
 * get called twice for the same key in the same run by construction).
 *
 * @returns the new disruption's internal id
 */
export async function writeMigratedDisruption(
  db: Kysely<DB>,
  params: WriteMigratedDisruptionParams,
): Promise<number> {
  return db.transaction().execute(async (trx) => {
    const finalState = params.states[params.states.length - 1]!
    const publicId = await generateUniqueSlug(trx, params.spec.slugContext)

    const inserted = await trx
      .insertInto('disruptions')
      .values({
        public_id: publicId,
        provider_id: params.providerId,
        operator_id: params.operatorId,
        category_id: params.categoryId,
        kind: params.spec.kind,
        classifier_version: params.spec.classifierVersion,
        is_news: params.spec.isNews,
        is_stop_change: params.spec.isStopChange,
        status: finalState.status,
        title: finalState.title,
        description: finalState.description,
        description_html: finalState.descriptionHtml,
        start_time: finalState.startTime,
        end_time: finalState.endTime,
        resume_time: finalState.resumeTime,
        first_seen_at: params.firstSeenAt,
        last_changed_at: finalState.timestamp,
        deleted_at: finalState.status === 'deleted' ? finalState.timestamp : null,
        content_hash: finalState.contentHash,
        grouping_key: params.spec.groupingKey,
        provider_meta: JSON.stringify(params.spec.providerMeta),
      })
      .returning('id')
      .executeTakeFirstOrThrow()

    await insertVersions(trx, inserted.id, params.states, params.importRunId)
    await insertImpacts(trx, inserted.id, params.lineIds, params.spec.kindMeta)

    await upsertExternalReference(
      trx,
      inserted.id,
      params.providerId,
      params.syntheticKey,
      params.firstSeenAt,
      finalState.timestamp,
    )

    if (finalState.status === 'active') {
      for (const member of params.members) {
        if (!member.deleted) {
          await upsertExternalReference(
            trx,
            inserted.id,
            params.providerId,
            member.wlId,
            params.firstSeenAt,
            finalState.timestamp,
          )
        }
      }
    }

    if (params.members.length > 0) {
      await trx
        .insertInto('disruption_redirects')
        .values(
          params.members.map((member) => ({
            legacy_id: String(member.trafficInfoId),
            disruption_id: inserted.id,
          })),
        )
        .onConflict((oc) =>
          oc.column('legacy_id').doUpdateSet((eb) => ({
            disruption_id: eb.ref('excluded.disruption_id'),
          })),
        )
        .execute()
    }

    return inserted.id
  })
}

/** Resume checkpoint: which of these synthetic keys ('group:{id}'/'raw:{id}') already have a disruption. */
export async function findAlreadyMigratedSyntheticKeys(
  db: Kysely<DB>,
  providerId: string,
  keys: string[],
): Promise<Set<string>> {
  if (keys.length === 0) {
    return new Set()
  }
  const rows = await db
    .selectFrom('external_references')
    .select('external_id')
    .where('entity_type', '=', 'disruption')
    .where('provider_id', '=', providerId)
    .where('external_id', 'in', keys)
    .execute()
  return new Set(rows.map((row) => row.external_id))
}

/** Resolves raw legacy traffic_info ids to the disruption they were migrated into, via disruption_redirects. */
export async function resolveDisruptionIdsByLegacyId(
  db: Kysely<DB>,
  legacyIds: string[],
): Promise<Map<string, number>> {
  if (legacyIds.length === 0) {
    return new Map()
  }
  const rows = await db
    .selectFrom('disruption_redirects')
    .select(['legacy_id', 'disruption_id'])
    .where('legacy_id', 'in', legacyIds)
    .execute()
  return new Map(rows.map((row) => [row.legacy_id, row.disruption_id]))
}

export async function insertLegacyPlatformsBatch(
  db: Kysely<DB>,
  rows: Array<{ disruptionId: number; wlPlatformId: number }>,
): Promise<void> {
  if (rows.length === 0) {
    return
  }
  await db
    .insertInto('legacy_disruption_platforms')
    .values(
      rows.map((row) => ({ disruption_id: row.disruptionId, wl_platform_id: row.wlPlatformId })),
    )
    .onConflict((oc) => oc.columns(['disruption_id', 'wl_platform_id']).doNothing())
    .execute()
}

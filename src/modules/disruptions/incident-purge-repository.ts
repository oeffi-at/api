// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely, RawBuilder } from 'kysely'

import type { DB } from '../../platform/database/types.js'
import { INCIDENT_PROVIDER_ID } from './domain/incident-window.js'

/**
 * Selection, manifest export and batched deletion of the disruptions of the
 * documented June 2024 data incident (domain/incident-window.ts), used by
 * cli/purge-incident-disruptions.ts.
 *
 * A candidate is a wiener-linien disruption whose `first_seen_at` lies in
 * `[from, to)` and, optionally, that was deleted within `maxLifetimeMinutes`
 * of its creation. Everything below uses the same predicate, so the dry-run
 * numbers, the manifest and the deletion always describe the same rows.
 *
 * Deleting a disruption cascades to disruption_versions, disruption_impacts,
 * disruption_media, disruption_redirects, legacy_disruption_platforms and
 * disruption_confirmations (ON DELETE CASCADE). `external_references` has no
 * foreign key (polymorphic `entity_type`/`entity_id`), so it is deleted
 * explicitly in the same transaction; `disruption_member_state` cascades from it.
 */

export interface PurgeFilter {
  from: Date
  to: Date
  /** Only candidates deleted within this many minutes after their creation. */
  maxLifetimeMinutes?: number
  /**
   * Only disruptions with an id up to this. The CLI sets it to the last id of
   * the manifest before deleting: a row that appears in the window after the
   * manifest was written gets a higher id and can therefore never be deleted
   * without being listed.
   */
  maxId?: number
}

function candidate(filter: PurgeFilter): RawBuilder<boolean> {
  const lifetime =
    filter.maxLifetimeMinutes === undefined
      ? sql``
      : sql` and d.deleted_at is not null
             and d.deleted_at - d.first_seen_at < (${filter.maxLifetimeMinutes}::int * interval '1 minute')`
  const upTo = filter.maxId === undefined ? sql`` : sql` and d.id <= ${filter.maxId}`
  return sql<boolean>`d.provider_id = ${INCIDENT_PROVIDER_ID}
    and d.first_seen_at >= ${filter.from} and d.first_seen_at < ${filter.to}${lifetime}${upTo}`
}

async function scalar(query: RawBuilder<{ n: string }>, db: Kysely<DB>): Promise<number> {
  const result = await query.execute(db)
  return Number(result.rows[0]!.n)
}

export async function countCandidates(db: Kysely<DB>, filter: PurgeFilter): Promise<number> {
  return scalar(
    sql<{ n: string }>`select count(*) as n from disruptions d where ${candidate(filter)}`,
    db,
  )
}

export interface DependentCounts {
  versions: number
  impacts: number
  media: number
  redirects: number
  legacyPlatforms: number
  confirmations: number
  externalReferences: number
  /** Editorial notices scoped to one of the candidates' public ids (the tool refuses to delete if any). */
  editorialNotices: number
}

export interface CandidateSummary {
  total: number
  /** Lifetime = deleted_at - first_seen_at as stored for the migrated disruption. */
  byLifetime: Record<string, number>
  byDay: Array<{ day: string; count: number }>
  dependents: DependentCounts
  firstSample: SampleRow[]
  lastSample: SampleRow[]
}

export interface SampleRow {
  publicId: string
  title: string
  firstSeenAt: string
  deletedAt: string | null
}

export async function summarizeCandidates(
  db: Kysely<DB>,
  filter: PurgeFilter,
): Promise<CandidateSummary> {
  const predicate = candidate(filter)
  const total = await countCandidates(db, filter)

  const lifetimes = await sql<{ label: string; n: string }>`
    select case
             when d.deleted_at is null then 'nie beendet'
             when d.deleted_at - d.first_seen_at < interval '5 minutes' then '<5min'
             when d.deleted_at - d.first_seen_at < interval '15 minutes' then '5-15min'
             when d.deleted_at - d.first_seen_at < interval '1 hour' then '15-60min'
             else '>=1h' end as label,
           count(*) as n
    from disruptions d where ${predicate} group by 1`.execute(db)
  const byLifetime: Record<string, number> = {
    '<5min': 0,
    '5-15min': 0,
    '15-60min': 0,
    '>=1h': 0,
    'nie beendet': 0,
  }
  for (const row of lifetimes.rows) byLifetime[row.label] = Number(row.n)

  const days = await sql<{ day: string; n: string }>`
    select to_char(d.first_seen_at at time zone 'Europe/Vienna', 'YYYY-MM-DD') as day, count(*) as n
    from disruptions d where ${predicate} group by 1 order by 1`.execute(db)

  const joined = (table: string, column = 'disruption_id') =>
    sql<{ n: string }>`select count(*) as n from ${sql.table(table)} t
      join disruptions d on d.id = t.${sql.id(column)} where ${predicate}`
  const dependents: DependentCounts = {
    versions: await scalar(joined('disruption_versions'), db),
    impacts: await scalar(joined('disruption_impacts'), db),
    media: await scalar(joined('disruption_media'), db),
    redirects: await scalar(joined('disruption_redirects'), db),
    legacyPlatforms: await scalar(joined('legacy_disruption_platforms'), db),
    confirmations: await scalar(joined('disruption_confirmations'), db),
    externalReferences: await scalar(
      sql<{ n: string }>`select count(*) as n from external_references t
        join disruptions d on d.id = t.entity_id
        where t.entity_type = 'disruption' and ${predicate}`,
      db,
    ),
    editorialNotices: await scalar(
      sql<{ n: string }>`select count(*) as n from editorial_notices t
        join disruptions d on d.public_id = t.scope_id
        where t.scope_type = 'disruption' and ${predicate}`,
      db,
    ),
  }

  const sample = async (direction: 'asc' | 'desc'): Promise<SampleRow[]> => {
    const order =
      direction === 'asc' ? sql`d.first_seen_at, d.id` : sql`d.first_seen_at desc, d.id desc`
    const result = await sql<{
      public_id: string
      title: string
      first_seen_at: Date
      deleted_at: Date | null
    }>`select d.public_id, d.title, d.first_seen_at, d.deleted_at
       from disruptions d where ${predicate} order by ${order} limit 10`.execute(db)
    return result.rows.map((row) => ({
      publicId: row.public_id,
      title: row.title,
      firstSeenAt: new Date(row.first_seen_at).toISOString(),
      deletedAt: row.deleted_at === null ? null : new Date(row.deleted_at).toISOString(),
    }))
  }

  return {
    total,
    byLifetime,
    byDay: days.rows.map((row) => ({ day: row.day, count: Number(row.n) })),
    dependents,
    firstSample: await sample('asc'),
    lastSample: await sample('desc'),
  }
}

interface ManifestRow {
  id: string
  public_id: string
  status: string
  kind: string
  category_id: number
  title: string
  description: string
  start_time: Date | null
  end_time: Date | null
  first_seen_at: Date
  last_changed_at: Date
  deleted_at: Date | null
  legacy_ids: string[]
  external_ids: string[]
}

/**
 * Streams the candidates in id order to `write`, one JSON line per
 * disruption (`legacy_ids` = disruption_redirects, `external_ids` =
 * external_references), and returns the number of rows written and the id of
 * the last one (0 when there is none). Nothing is deleted here — the CLI
 * writes the manifest first, then purges up to that id.
 */
export async function exportCandidates(
  db: Kysely<DB>,
  filter: PurgeFilter,
  batchSize: number,
  write: (line: string) => Promise<void>,
): Promise<{ written: number; lastId: number }> {
  const predicate = candidate(filter)
  let afterId = 0
  let written = 0
  for (;;) {
    const result = await sql<ManifestRow>`
      select d.id, d.public_id, d.status, d.kind, d.category_id, d.title, d.description,
             d.start_time, d.end_time, d.first_seen_at, d.last_changed_at, d.deleted_at,
             coalesce((select array_agg(r.legacy_id order by r.legacy_id)
                       from disruption_redirects r where r.disruption_id = d.id), '{}') as legacy_ids,
             coalesce((select array_agg(e.external_id order by e.external_id)
                       from external_references e
                       where e.entity_type = 'disruption' and e.entity_id = d.id), '{}') as external_ids
      from disruptions d
      where ${predicate} and d.id > ${afterId}
      order by d.id limit ${batchSize}`.execute(db)
    if (result.rows.length === 0) {
      return { written, lastId: afterId }
    }
    for (const row of result.rows) {
      await write(
        JSON.stringify({
          type: 'disruption',
          id: Number(row.id),
          public_id: row.public_id,
          status: row.status,
          kind: row.kind,
          category_id: Number(row.category_id),
          title: row.title,
          description: row.description,
          start_time: row.start_time,
          end_time: row.end_time,
          first_seen_at: row.first_seen_at,
          last_changed_at: row.last_changed_at,
          deleted_at: row.deleted_at,
          legacy_ids: row.legacy_ids,
          external_ids: row.external_ids,
        }),
      )
      written += 1
    }
    afterId = Number(result.rows[result.rows.length - 1]!.id)
  }
}

/**
 * Deletes up to `batchSize` candidates (and their external_references) in one
 * transaction and returns how many disruptions were removed; 0 = none left.
 * Calling it again continues where an aborted run stopped.
 */
export async function purgeBatch(
  db: Kysely<DB>,
  filter: PurgeFilter,
  batchSize: number,
): Promise<number> {
  return db.transaction().execute(async (trx) => {
    const result = await sql<{ id: string }>`
      select d.id from disruptions d where ${candidate(filter)}
      order by d.id limit ${batchSize}`.execute(trx)
    const ids = result.rows.map((row) => Number(row.id))
    if (ids.length === 0) {
      return 0
    }
    await trx
      .deleteFrom('external_references')
      .where('entity_type', '=', 'disruption')
      .where('entity_id', 'in', ids)
      .execute()
    await trx.deleteFrom('disruptions').where('id', 'in', ids).execute()
    return ids.length
  })
}

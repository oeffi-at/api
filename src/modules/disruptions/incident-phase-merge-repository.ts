// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Transaction } from 'kysely'

import type { DB } from '../../platform/database/types.js'
import { planIncidentPhaseMerges } from './domain/incident-phase-merge.js'
import type { IncidentPhaseCandidate, IncidentPhaseMerge } from './domain/incident-phase-merge.js'
import { isStopNotice } from './domain/stop-notice-groups.js'

/**
 * Folds the phases of an incident into one Disruption (Nachtrag 2026-11-20 zu
 * ADR-0040) — see domain/incident-phase-merge.ts for the rule. Runs at the end
 * of every grouped import, in its transaction, after termination and
 * duplicate consolidation: only then is it known which phase has just ended.
 * The backlog goes through the same code via
 * platform/database/cli/merge-incident-phases.ts.
 *
 * Mirrors the follow-up merge (follow-up-merge-repository.ts) where the
 * situation is the same:
 *  - external references (with their member state) move to the survivor, so
 *    no reference points at a deleted row. Unlike there they are retired
 *    (ADR-0024): the phase is over, and a live member with a different text
 *    would make the next tick's kill-group check (ADR-0028) split the
 *    survivor apart again. A later message under the same name becomes a new
 *    Disruption, as for any retired reference;
 *  - each folded slug, and every redirect that pointed at it, resolves to the
 *    survivor (301, ADR-0007/ADR-0015);
 *  - confirmations are summed (ADR-0012).
 *
 * The history is kept: the folded phases' versions come first (in the order
 * the phases ran), then the survivor's own, renumbered from 1. A folded phase's own
 * "beendet" versions are dropped — the incident did not end there, it went on
 * under the next phase. The survivor's text, lifecycle and translations stay
 * untouched; it already carries the current phase.
 */

export interface IncidentPhaseMergeResult {
  /** Phases folded into another one. */
  merged: number
  /** Candidates examined. */
  examined: number
  merges: Array<{
    survivorPublicId: string
    foldedPublicIds: string[]
    title: string
    lineNames: string[]
    kind: string
    startTime: string | null
    status: 'active' | 'deleted'
  }>
}

interface CandidateRow {
  id: string | number
  public_id: string
  provider_id: string
  category_id: number
  is_news: boolean
  kind: string
  status: 'active' | 'deleted'
  title: string
  start_time: Date | null
  first_seen_at: Date
  deleted_at: Date | null
  line_names: string[] | null
}

export type IncidentPhaseScope =
  /** The import: phases of what is active or ended within the last hour. */
  | { mode: 'import'; observedAt: Date }
  /** The backlog CLI: every incident with more than one phase. */
  | { mode: 'backlog' }

async function loadCandidates(
  trx: Transaction<DB>,
  params: { providerId: string; newsCategoryIds: readonly number[]; scope: IncidentPhaseScope },
): Promise<IncidentPhaseCandidate[]> {
  const newsIds = [...params.newsCategoryIds]
  const inScope = sql`
    d.provider_id = ${params.providerId}
    and d.start_time is not null
    and d.is_news = false
    and d.kind = 'disruption'
    and d.is_stop_change = false
    and not (d.category_id = any(${newsIds}::int[]))
  `
  // Anchors are the start minutes worth looking at; every row of the scope
  // that started in one of them is a candidate. The join on the begin
  // expression uses disruptions_begin_idx (migration 20261103120000).
  const anchors =
    params.scope.mode === 'import'
      ? sql`
          select distinct date_trunc('minute', d.start_time) as minute
          from disruptions d
          where ${inScope}
            and (
              d.status = 'active'
              or d.deleted_at >= ${new Date(params.scope.observedAt.getTime() - 60 * 60_000)}
            )
        `
      : sql`
          select date_trunc('minute', d.start_time) as minute
          from disruptions d
          where ${inScope}
          group by date_trunc('minute', d.start_time), btrim(d.title), d.kind
          having count(*) > 1
        `
  const result = await sql<CandidateRow>`
    with anchors as (${anchors}),
    picked as (
      select distinct d.id
      from (select distinct minute from anchors) a
      join disruptions d
        on coalesce(d.start_time, d.first_seen_at) >= a.minute
       and coalesce(d.start_time, d.first_seen_at) < a.minute + interval '1 minute'
      where ${inScope}
    )
    select
      d.id, d.public_id, d.provider_id, d.category_id, d.is_news, d.kind, d.status,
      d.title, d.start_time, d.first_seen_at, d.deleted_at,
      (
        select array_agg(distinct l.name)
        from disruption_impacts di
        join lines l on l.id = di.line_id
        where di.disruption_id = d.id
      ) as line_names
    from picked p
    join disruptions d on d.id = p.id
  `.execute(trx)

  return result.rows.map((row) => ({
    id: Number(row.id),
    publicId: row.public_id,
    kind: row.kind,
    status: row.status,
    title: row.title,
    startTime: row.start_time === null ? null : new Date(row.start_time),
    lineNames: row.line_names ?? [],
    isStopNotice: isStopNotice({
      providerId: row.provider_id,
      categoryId: row.category_id,
      isNews: row.is_news,
    }),
    firstSeenAt: new Date(row.first_seen_at),
    deletedAt: row.deleted_at === null ? null : new Date(row.deleted_at),
  }))
}

async function applyMerge(
  trx: Transaction<DB>,
  merge: IncidentPhaseMerge,
  observedAt: Date,
): Promise<void> {
  const survivorId = merge.survivor.id
  const foldedIds = merge.folded.map((f) => f.id)
  const order = [...foldedIds, survivorId]

  await trx
    .deleteFrom('disruption_versions')
    .where('disruption_id', 'in', foldedIds)
    .where('status', '=', 'deleted')
    .execute()

  // Renumber in two steps: (disruption_id, version_no) is unique and checked
  // row by row, so the new numbers go through a negative range first.
  await sql`
    update disruption_versions v
    set disruption_id = ${survivorId},
        version_no = -r.rn
    from (
      select id, row_number() over (
        order by array_position(${order}::bigint[], disruption_id), version_no
      ) as rn
      from disruption_versions
      where disruption_id = any(${order}::bigint[])
    ) r
    where v.id = r.id
  `.execute(trx)
  await sql`
    update disruption_versions
    set version_no = -version_no
    where disruption_id = ${survivorId} and version_no < 0
  `.execute(trx)
  // A version that was still open (or closed by a dropped "beendet"
  // version) now has a successor; it ends where that one starts, as in the
  // follow-up merge. The survivor's current version stays open.
  await sql`
    update disruption_versions v
    set valid_to = n.next_valid_from
    from (
      select id, lead(valid_from) over (order by version_no) as next_valid_from
      from disruption_versions
      where disruption_id = ${survivorId}
    ) n
    where v.id = n.id
      and n.next_valid_from is not null
      and v.disruption_id = ${survivorId}
      and v.version_no < (select max(version_no) from disruption_versions where disruption_id = ${survivorId})
  `.execute(trx)

  await trx
    .updateTable('external_references')
    .set({ retired_at: observedAt })
    .where('entity_type', '=', 'disruption')
    .where('entity_id', 'in', foldedIds)
    .where('retired_at', 'is', null)
    .execute()
  await trx
    .updateTable('external_references')
    .set({ entity_id: survivorId })
    .where('entity_type', '=', 'disruption')
    .where('entity_id', 'in', foldedIds)
    .execute()

  await trx
    .updateTable('disruption_redirects')
    .set({ disruption_id: survivorId })
    .where('disruption_id', 'in', foldedIds)
    .execute()
  await trx
    .insertInto('disruption_redirects')
    .values(merge.folded.map((f) => ({ legacy_id: f.publicId, disruption_id: survivorId })))
    .onConflict((oc) =>
      oc
        .column('legacy_id')
        .doUpdateSet((eb) => ({ disruption_id: eb.ref('excluded.disruption_id') })),
    )
    .execute()

  const transferred = await trx
    .selectFrom('disruptions')
    .select(({ fn }) => fn.sum<string>('confirmation_count').as('total'))
    .where('id', 'in', foldedIds)
    .executeTakeFirst()
  const total = Number(transferred?.total ?? 0)
  if (total > 0) {
    await trx
      .updateTable('disruptions')
      .set((eb) => ({ confirmation_count: eb('confirmation_count', '+', total) }))
      .where('id', '=', survivorId)
      .execute()
  }

  await trx.deleteFrom('disruptions').where('id', 'in', foldedIds).execute()
}

export async function mergeIncidentPhases(
  trx: Transaction<DB>,
  params: { providerId: string; newsCategoryIds: readonly number[]; scope: IncidentPhaseScope },
): Promise<IncidentPhaseMergeResult> {
  const candidates = await loadCandidates(trx, params)
  const merges = planIncidentPhaseMerges(candidates)
  const observedAt = params.scope.mode === 'import' ? params.scope.observedAt : new Date()
  for (const merge of merges) {
    await applyMerge(trx, merge, observedAt)
  }
  return {
    examined: candidates.length,
    merged: merges.reduce((sum, m) => sum + m.folded.length, 0),
    merges: merges.map((m) => ({
      survivorPublicId: m.survivor.publicId,
      foldedPublicIds: m.folded.map((f) => f.publicId),
      title: m.survivor.title,
      lineNames: [...m.survivor.lineNames].sort((a, b) =>
        a.localeCompare(b, 'de', { numeric: true }),
      ),
      kind: m.survivor.kind,
      startTime: m.survivor.startTime?.toISOString() ?? null,
      status: m.survivor.status,
    })),
  }
}

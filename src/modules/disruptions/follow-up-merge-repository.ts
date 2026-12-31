// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Transaction } from 'kysely'

import type { DB } from '../../platform/database/types.js'
import { planFollowUpChains } from './domain/follow-up-chains.js'
import type { FollowUpCandidate, FollowUpChain } from './domain/follow-up-chains.js'

/**
 * Backlog merge of word-identical follow-up messages (Nachtrag 2026-11 zu
 * ADR-0024/ADR-0037) — see domain/follow-up-chains.ts for which Disruptions
 * form a chain, and platform/database/cli/merge-word-identical-follow-ups.ts
 * for the dry-run/--force wrapper.
 *
 * Each chain is folded into its oldest member, mirroring ADR-0015's
 * consolidation where the situation is the same:
 *  - external references (retired and live, with their member state) move
 *    to the canonical row, so the next import resumes it instead of
 *    re-creating a follow-up;
 *  - every follow-up slug and any redirect pointing at it resolves to the
 *    canonical row (301, ADR-0007/ADR-0015);
 *  - confirmations are summed.
 *
 * Unlike ADR-0015 the history is kept, not dropped: the follow-ups' versions
 * are appended to the canonical row in order (renumbered), so the detail
 * page shows the whole run — "aktiv, beendet, aktiv, …" — under one slug.
 * The canonical row then takes over the newest member's lifecycle (status,
 * times, deleted_at, content hash, provider_meta, grouping key) — exactly the
 * state the import's own resumption would have reached. Its own text and
 * description_html stay: the text is identical by definition, and the
 * canonical row's mirrored media files are the ones its HTML references.
 */

export interface FollowUpMergeResult {
  chains: Array<{
    canonicalPublicId: string
    followUpPublicIds: string[]
    title: string
    lineNames: string[]
    kind: string
    status: 'active' | 'deleted'
    firstSeenAt: string
    lastFollowUpAt: string
    /** At least one line is a night line (N…); these are checked separately. */
    nightLine: boolean
  }>
  merged: number
  /** Candidates examined (Disruptions sharing an external_id with another one). */
  examined: number
}

interface CandidateRow {
  id: number
  public_id: string
  provider_id: string
  kind: string
  category_id: number
  is_news: boolean
  status: 'active' | 'deleted'
  title: string
  description: string
  grouping_key: string
  first_seen_at: Date
  deleted_at: Date | null
  end_time: Date | null
  resume_time: Date | null
  external_ids: string[]
  line_names: string[] | null
}

async function loadCandidates(
  trx: Transaction<DB>,
  providerId: string,
): Promise<FollowUpCandidate[]> {
  const result = await sql<CandidateRow>`
    with shared as (
      select external_id
      from external_references
      where entity_type = 'disruption' and provider_id = ${providerId}
      group by external_id
      having count(distinct entity_id) > 1
    )
    select
      d.id, d.public_id, d.provider_id, d.kind, d.category_id, d.is_news, d.status,
      d.title, d.description, d.grouping_key, d.deleted_at,
      -- When the import first saw it: its references carry the import's own
      -- observation time (disruptions.first_seen_at is the DB clock).
      coalesce(
        (
          select min(er.first_seen_at)
          from external_references er
          where er.entity_type = 'disruption' and er.entity_id = d.id
        ),
        d.first_seen_at
      ) as first_seen_at,
      d.end_time, d.resume_time,
      (
        select array_agg(distinct er.external_id)
        from external_references er
        where er.entity_type = 'disruption' and er.entity_id = d.id
      ) as external_ids,
      (
        select array_agg(distinct l.name)
        from disruption_impacts di
        join lines l on l.id = di.line_id
        where di.disruption_id = d.id
      ) as line_names
    from disruptions d
    where d.provider_id = ${providerId}
      and d.kind <> 'elevator'
      and d.is_news = false
      and exists (
        select 1
        from external_references er
        join shared on shared.external_id = er.external_id
        where er.entity_type = 'disruption' and er.provider_id = ${providerId}
          and er.entity_id = d.id
      )
  `.execute(trx)
  return result.rows.map((row) => ({
    id: Number(row.id),
    publicId: row.public_id,
    providerId: row.provider_id,
    kind: row.kind,
    categoryId: row.category_id,
    isNews: row.is_news,
    status: row.status,
    title: row.title,
    description: row.description,
    groupingKey: row.grouping_key,
    lineNames: row.line_names ?? [],
    externalIds: row.external_ids ?? [],
    firstSeenAt: new Date(row.first_seen_at),
    deletedAt: row.deleted_at === null ? null : new Date(row.deleted_at),
    endTime: row.end_time === null ? null : new Date(row.end_time),
    resumeTime: row.resume_time === null ? null : new Date(row.resume_time),
  }))
}

async function applyChain(trx: Transaction<DB>, chain: FollowUpChain): Promise<void> {
  const canonicalId = chain.canonical.id
  const followUpIds = chain.followUps.map((f) => f.id)

  // History: append each follow-up's versions in order, renumbered after the
  // canonical row's current last version.
  for (const followUp of chain.followUps) {
    await sql`
      update disruption_versions
      set disruption_id = ${canonicalId},
          version_no = version_no + (
            select coalesce(max(version_no), 0) from disruption_versions where disruption_id = ${canonicalId}
          )
      where disruption_id = ${followUp.id}
    `.execute(trx)
  }
  // A follow-up's predecessor ended with an open last version; it now has a
  // successor, so it gets that successor's start as its end.
  await sql`
    update disruption_versions v
    set valid_to = n.next_valid_from
    from (
      select id, lead(valid_from) over (order by version_no) as next_valid_from
      from disruption_versions
      where disruption_id = ${canonicalId}
    ) n
    where v.id = n.id and v.valid_to is null and n.next_valid_from is not null
  `.execute(trx)

  await trx
    .updateTable('external_references')
    .set({ entity_id: canonicalId })
    .where('entity_type', '=', 'disruption')
    .where('entity_id', 'in', followUpIds)
    .execute()

  await trx
    .updateTable('disruption_redirects')
    .set({ disruption_id: canonicalId })
    .where('disruption_id', 'in', followUpIds)
    .execute()
  await trx
    .insertInto('disruption_redirects')
    .values(chain.followUps.map((f) => ({ legacy_id: f.publicId, disruption_id: canonicalId })))
    .onConflict((oc) =>
      oc
        .column('legacy_id')
        .doUpdateSet((eb) => ({ disruption_id: eb.ref('excluded.disruption_id') })),
    )
    .execute()

  const latest = await trx
    .selectFrom('disruptions')
    .select([
      'status',
      'start_time',
      'end_time',
      'resume_time',
      'deleted_at',
      'content_hash',
      'last_changed_at',
      'provider_meta',
      'grouping_key',
    ])
    .where('id', '=', chain.followUps[chain.followUps.length - 1]!.id)
    .executeTakeFirstOrThrow()
  const transferred = await trx
    .selectFrom('disruptions')
    .select(({ fn }) => fn.sum<string>('confirmation_count').as('total'))
    .where('id', 'in', followUpIds)
    .executeTakeFirst()

  await trx
    .updateTable('disruptions')
    .set((eb) => ({
      status: latest.status,
      start_time: latest.start_time,
      end_time: latest.end_time,
      resume_time: latest.resume_time,
      deleted_at: latest.deleted_at,
      content_hash: latest.content_hash,
      last_changed_at: latest.last_changed_at,
      provider_meta: JSON.stringify(latest.provider_meta),
      grouping_key: latest.grouping_key,
      confirmation_count: eb('confirmation_count', '+', Number(transferred?.total ?? 0)),
    }))
    .where('id', '=', canonicalId)
    .execute()

  await trx.deleteFrom('disruptions').where('id', 'in', followUpIds).execute()
}

/** Plans and applies the merge inside `trx` — the caller decides whether to commit (dry run = roll back). */
export async function mergeWordIdenticalFollowUps(
  trx: Transaction<DB>,
  params: { providerId: string },
): Promise<FollowUpMergeResult> {
  const candidates = await loadCandidates(trx, params.providerId)
  const chains = planFollowUpChains(candidates)
  for (const chain of chains) {
    await applyChain(trx, chain)
  }
  return {
    examined: candidates.length,
    merged: chains.reduce((sum, c) => sum + c.followUps.length, 0),
    chains: chains.map((chain) => {
      const all = [chain.canonical, ...chain.followUps]
      const last = all[all.length - 1]!
      return {
        canonicalPublicId: chain.canonical.publicId,
        followUpPublicIds: chain.followUps.map((f) => f.publicId),
        title: chain.canonical.title,
        lineNames: [...chain.canonical.lineNames].sort(),
        kind: chain.canonical.kind,
        status: last.status,
        firstSeenAt: chain.canonical.firstSeenAt.toISOString(),
        lastFollowUpAt: last.firstSeenAt.toISOString(),
        nightLine: chain.canonical.lineNames.some((line) => /^N\d/i.test(line)),
      }
    }),
  }
}

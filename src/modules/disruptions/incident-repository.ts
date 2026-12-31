// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Transaction } from 'kysely'

import type { DB } from '../../platform/database/types.js'
import { planIncidents } from './domain/incidents.js'
import type { IncidentCandidate } from './domain/incidents.js'
import { isStopNotice } from './domain/stop-notice-groups.js'

/**
 * Assigns disruptions to incidents (ADR-0047) — see domain/incidents.ts for
 * the rule. Runs at the end of every grouped import, in its transaction,
 * after the incident phases were folded (incident-phase-merge-repository.ts):
 * a phase folded away must not keep an incident of one member alive. The
 * backlog goes through the same code via
 * platform/database/cli/assign-incidents.ts.
 *
 * Writes only `disruptions.incident_id` and the `incidents` table; the
 * disruptions themselves, their history and their slugs stay untouched.
 */

export interface IncidentAssignmentResult {
  /** Candidates examined. */
  examined: number
  created: number
  /** Disruptions whose incident_id changed (set, moved or cleared). */
  reassigned: number
  /** Incidents removed because fewer than two members were left. */
  dissolved: number
  incidents: Array<{
    publicId: string
    title: string
    startTime: string
    members: Array<{ publicId: string; title: string; lineNames: string[] }>
    isNew: boolean
  }>
}

export type IncidentScope =
  /** The import: incidents of what is active or ended within the last hour. */
  | { mode: 'import'; observedAt: Date }
  /** The backlog CLI: every start minute with more than one candidate. */
  | { mode: 'backlog' }

interface CandidateRow {
  id: string | number
  public_id: string
  provider_id: string
  category_id: number
  is_news: boolean
  kind: string
  title: string
  start_time: Date | null
  first_seen_at: Date
  incident_id: string | number | null
  line_names: string[] | null
  external_ids: string[] | null
}

type Candidate = IncidentCandidate & { lineNames: string[] }

async function loadCandidates(
  trx: Transaction<DB>,
  params: { providerId: string; newsCategoryIds: readonly number[]; scope: IncidentScope },
): Promise<Candidate[]> {
  const newsIds = [...params.newsCategoryIds]
  const inScope = sql`
    d.provider_id = ${params.providerId}
    and d.start_time is not null
    and d.is_news = false
    and d.kind = 'disruption'
    and d.is_stop_change = false
    and not (d.category_id = any(${newsIds}::int[]))
  `
  // Same anchoring as the phase merge: the start minutes worth looking at;
  // every row of the scope that started in one of them is a candidate, and
  // so is every row that already belongs to an incident of such a minute.
  const scope = params.scope
  const anchors =
    scope.mode === 'import'
      ? sql`
          select distinct date_trunc('minute', d.start_time) as minute
          from disruptions d
          where ${inScope}
            and (
              d.status = 'active'
              or d.deleted_at >= ${new Date(scope.observedAt.getTime() - 60 * 60_000)}
            )
        `
      : sql`
          select date_trunc('minute', d.start_time) as minute
          from disruptions d
          where ${inScope}
          group by date_trunc('minute', d.start_time)
          having count(*) > 1
        `
  // Rows of the anchored minutes, then (Nachtrag 2026-12-04 zu ADR-0047)
  // every row sharing a WL event number with them — such a row may have
  // started hours earlier or later — and finally every row of an incident
  // one of those already belongs to, so that no member is judged without its
  // partners (it would be detached).
  const eventNumberPattern = '^I[0-9]{8}-[0-9]+(-F[0-9]+)?$'
  const result = await sql<CandidateRow>`
    with anchors as (${anchors}),
    minute_rows as (
      select distinct d.id
      from (select distinct minute from anchors) a
      join disruptions d
        on coalesce(d.start_time, d.first_seen_at) >= a.minute
       and coalesce(d.start_time, d.first_seen_at) < a.minute + interval '1 minute'
      where d.provider_id = ${params.providerId}
        and (${inScope} or d.incident_id is not null)
    ),
    event_numbers as (
      select distinct regexp_replace(er.external_id, '-F[0-9]+$', '') as number
      from minute_rows m
      join external_references er
        on er.entity_type = 'disruption' and er.entity_id = m.id
      where er.provider_id = ${params.providerId}
        and er.external_id ~ ${eventNumberPattern}
    ),
    event_rows as (
      select m.id from minute_rows m
      union
      select er.entity_id
      from event_numbers n
      join external_references er
        on er.entity_type = 'disruption'
       and er.provider_id = ${params.providerId}
       -- Gleichheit auf der Stammnummer statt eines Musters je Nummer: so
       -- kann Postgres einen Hash-Join nehmen. Mit dem Muster wuchs die
       -- Abfrage mit Nummern × Referenzen und lief im Backlog stundenlang.
       and er.external_id ~ ${eventNumberPattern}
       and regexp_replace(er.external_id, '-F[0-9]+$', '') = n.number
      join disruptions d on d.id = er.entity_id
      where ${inScope} or d.incident_id is not null
    ),
    picked as (
      select e.id from event_rows e
      union
      select d.id
      from disruptions d
      where d.incident_id in (
        select d2.incident_id from disruptions d2
        where d2.id in (select id from event_rows) and d2.incident_id is not null
      )
    )
    select
      d.id, d.public_id, d.provider_id, d.category_id, d.is_news, d.kind,
      d.title, d.start_time, d.first_seen_at, d.incident_id,
      (
        select array_agg(distinct l.name)
        from disruption_impacts di
        join lines l on l.id = di.line_id
        where di.disruption_id = d.id
      ) as line_names,
      (
        select array_agg(distinct er.external_id)
        from external_references er
        where er.entity_type = 'disruption' and er.entity_id = d.id
      ) as external_ids
    from picked p
    join disruptions d on d.id = p.id
  `.execute(trx)

  return result.rows.map((row) => ({
    id: Number(row.id),
    publicId: row.public_id,
    // Rows outside the scope (picked only for their incident) must not
    // qualify again: a reclassified row leaves its incident.
    kind:
      row.is_news || newsIds.includes(row.category_id) || row.start_time === null
        ? `out-of-scope:${row.kind}`
        : row.kind,
    isStopNotice: isStopNotice({
      providerId: row.provider_id,
      categoryId: row.category_id,
      isNews: row.is_news,
    }),
    startTime: row.start_time === null ? null : new Date(row.start_time),
    title: row.title,
    lineNames: row.line_names ?? [],
    externalIds: row.external_ids ?? [],
    firstSeenAt: new Date(row.first_seen_at),
    incidentId: row.incident_id === null ? null : Number(row.incident_id),
  }))
}

export async function assignIncidents(
  trx: Transaction<DB>,
  params: { providerId: string; newsCategoryIds: readonly number[]; scope: IncidentScope },
): Promise<IncidentAssignmentResult> {
  const candidates = await loadCandidates(trx, params)
  const plan = planIncidents(candidates)

  let created = 0
  let reassigned = 0
  const touchedIncidentIds = new Set<number>()
  const report: IncidentAssignmentResult['incidents'] = []

  for (const incident of plan.incidents) {
    let incidentId = incident.incidentId
    let publicId = incident.publicId
    let retitled = false
    if (incidentId === null) {
      // The slug is the member seen first. Should an incident of that slug
      // still exist (it lost that member to another group), the next
      // member's slug is used — two groups must never share an incident.
      for (const member of incident.members) {
        const inserted = await trx
          .insertInto('incidents')
          .values({
            public_id: member.publicId,
            provider_id: params.providerId,
            title: incident.title,
            start_time: incident.startTime,
          })
          .onConflict((oc) => oc.column('public_id').doNothing())
          .returning('id')
          .executeTakeFirst()
        if (inserted) {
          incidentId = Number(inserted.id)
          publicId = member.publicId
          break
        }
      }
      // Deliberately fatal: every member's slug being taken means two groups
      // claim the same rows, which planIncidents rules out. Rolling the tick
      // back is safer than writing a half-assigned state.
      if (incidentId === null) {
        throw new Error(`no free incident slug for ${incident.publicId}`)
      }
      created++
    } else {
      const existing = await trx
        .selectFrom('incidents')
        .select(['public_id', 'title', 'start_time'])
        .where('id', '=', incidentId)
        .executeTakeFirstOrThrow()
      publicId = existing.public_id
      // Members linked by a WL event number may differ in wording and start
      // (Nachtrag 2026-12-04 zu ADR-0047): the incident follows the newest
      // wording and the earliest start.
      if (
        existing.title !== incident.title ||
        new Date(existing.start_time).getTime() !== incident.startTime.getTime()
      ) {
        await trx
          .updateTable('incidents')
          .set({ title: incident.title, start_time: incident.startTime })
          .where('id', '=', incidentId)
          .execute()
        retitled = true
      }
    }
    touchedIncidentIds.add(incidentId)

    const moving = incident.members.filter((m) => m.incidentId !== incidentId)
    if (moving.length > 0) {
      for (const m of moving) if (m.incidentId !== null) touchedIncidentIds.add(m.incidentId)
      await trx
        .updateTable('disruptions')
        .set({ incident_id: incidentId })
        .where(
          'id',
          'in',
          moving.map((m) => m.id),
        )
        .execute()
      reassigned += moving.length
    }
    // Title or start changes are reported too, so a dry run shows them.
    if (moving.length > 0 || incident.incidentId === null || retitled) {
      report.push({
        publicId,
        title: incident.title,
        startTime: incident.startTime.toISOString(),
        members: incident.members.map((m) => ({
          publicId: m.publicId,
          title: m.title,
          lineNames: [...m.lineNames].sort((a, b) => a.localeCompare(b, 'de', { numeric: true })),
        })),
        isNew: incident.incidentId === null,
      })
    }
  }

  if (plan.detach.length > 0) {
    for (const d of plan.detach) touchedIncidentIds.add(d.incidentId!)
    await trx
      .updateTable('disruptions')
      .set({ incident_id: null })
      .where(
        'id',
        'in',
        plan.detach.map((d) => d.id),
      )
      .execute()
    reassigned += plan.detach.length
  }

  // An incident left with fewer than two members is dissolved. Phase merges
  // delete folded rows, which clears their incident_id by the foreign key;
  // the survivor is a candidate here, so its incident is checked too.
  for (const c of candidates) if (c.incidentId !== null) touchedIncidentIds.add(c.incidentId)
  let dissolved = 0
  if (touchedIncidentIds.size > 0) {
    const leftovers = await sql<{ id: string }>`
      select i.id
      from incidents i
      where i.id = any(${[...touchedIncidentIds]}::bigint[])
        and (select count(*) from disruptions d where d.incident_id = i.id) < 2
    `.execute(trx)
    if (leftovers.rows.length > 0) {
      const ids = leftovers.rows.map((r) => Number(r.id))
      await trx
        .updateTable('disruptions')
        .set({ incident_id: null })
        .where('incident_id', 'in', ids)
        .execute()
      const deleted = await trx.deleteFrom('incidents').where('id', 'in', ids).executeTakeFirst()
      dissolved = Number(deleted.numDeletedRows)
    }
  }

  return {
    examined: candidates.length,
    created,
    reassigned,
    dissolved,
    incidents: report,
  }
}

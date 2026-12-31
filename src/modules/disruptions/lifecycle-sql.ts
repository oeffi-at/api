// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { RawBuilder } from 'kysely'

/**
 * Read-side lifecycle fields and the `lifecycle` list filter (ADR-0035), as
 * one SQL definition shared by GET /v1/disruptions, its detail and the
 * monitor endpoint — see disruptions-read-repository.ts.
 *
 * Joined as `LEFT JOIN LATERAL (...) AS lifecycle ON true` against
 * `disruptions`, it yields per disruption:
 *
 *  - `last_seen_at`: latest positive feed sighting of any of its
 *    external_references, retired ones included — a retired reference
 *    (ADR-0024) still carries the last sighting of this, the old event. Comes
 *    from external_references alone, so it is there even without member
 *    state. `null` only for a disruption without any reference.
 *  - `effective_end_time`: SQL twin of domain/member-lifecycle.ts
 *    #effectiveGroupEnd. Member pool = the non-retired references; for a
 *    completely retired old event its retired references with their frozen
 *    state instead. Deciding members = the present ones (pending included);
 *    without any present member (the event ended by disappearing) its last
 *    composition, i.e. the members with the latest `missing_since_at`.
 *    Elevator → null; no deciding member, or any without state or without
 *    `coalesce(resume_time, end_time)` → null; otherwise the latest member
 *    end. `coalesce(resume_time, end_time)` is the deliberate resume-first
 *    rule of effectiveMemberEnd, not a convenience; a resume_time not after
 *    the member's start_time is ignored there as well (plausibleResumeTime), so is an end_time before it (plausibleEndTime). The integration tests run
 *    the same fixtures through both implementations.
 *
 * Unlike the import (disruptions-repository.ts#loadCurrentMembers), this
 * public, historical view does NOT filter `retired_at IS NULL` wholesale.
 */
export const LIFECYCLE_JOIN = sql<{
  last_seen_at: Date | null
  effective_end_time: Date | null
}>`(
  with refs as (
    select
      ref.last_seen_at,
      ref.retired_at is null as is_current,
      ms.external_reference_id is not null as has_state,
      coalesce(ms.is_present, true) as is_present,
      ms.missing_since_at,
      coalesce(
        case
          when ms.start_time is null or ms.resume_time > ms.start_time then ms.resume_time
        end,
        case
          when ms.start_time is null or ms.end_time >= ms.start_time then ms.end_time
        end
      ) as member_end
    from external_references ref
    left join disruption_member_state ms on ms.external_reference_id = ref.id
    where ref.entity_type = 'disruption' and ref.entity_id = disruptions.id
  ),
  pool as (
    select * from refs where is_current = (select bool_or(is_current) from refs)
  ),
  deciding as (
    select * from pool
    where case
      when (select bool_or(is_present) from pool) then is_present
      else missing_since_at = (select max(missing_since_at) from pool)
    end
  )
  select
    (select max(last_seen_at) from refs) as last_seen_at,
    case
      when disruptions.kind = 'elevator' then null
      when (select count(*) from deciding) = 0 then null
      when (select bool_or(not has_state or member_end is null) from deciding) then null
      else (select max(member_end) from deciding)
    end as effective_end_time
)`

/**
 * An acute disruption the feed has not confirmed for this long counts as
 * ended (and, in the frontend, as stale) even without a known end — the
 * frontend's `STALE_SILENCE_MS` (src/lib/disruptionLifecycle.ts in oeffi)
 * must stay equal. Judged on `last_seen_at`, never `last_changed_at`.
 */
export const SILENCE_THRESHOLD_DAYS = 7

/**
 * The frontend's three display states (`displayStatus` in oeffi's
 * src/lib/disruptionLifecycle.ts), as values of the `lifecycle` list filter.
 * `current` in the public query is an alias for `active` + `planned`.
 */
export const LIFECYCLE_STATUSES = ['active', 'planned', 'ended'] as const
export type LifecycleStatus = (typeof LIFECYCLE_STATUSES)[number]

/**
 * The frontend's `displayStatus(d, now) === 'ended'`, evaluated in SQL so a
 * paginated list can filter before counting and paging. Requires the
 * `lifecycle` lateral join above. Every branch is null-safe (`coalesce(...,
 * false)`), so `NOT ended` is exactly "current".
 *
 * Order mirrors displayStatus: deleted → ended; elevator → never ended by
 * time; a future start → planned (not ended); effective end passed without a
 * later sighting → ended; an acute notice silent for SILENCE_THRESHOLD_DAYS →
 * ended.
 */
export function lifecycleEndedPredicate(now: Date): RawBuilder<boolean> {
  return sql<boolean>`(
    disruptions.status = 'deleted'
    or (
      disruptions.kind <> 'elevator'
      and not coalesce(disruptions.start_time > ${now}::timestamptz, false)
      and (
        coalesce(
          lifecycle.effective_end_time <= ${now}::timestamptz
          and (lifecycle.last_seen_at is null or lifecycle.last_seen_at <= lifecycle.effective_end_time),
          false
        )
        or coalesce(
          disruptions.kind = 'disruption'
          and not disruptions.is_stop_change
          and not disruptions.is_news
          and lifecycle.last_seen_at < ${now}::timestamptz - make_interval(days => ${SILENCE_THRESHOLD_DAYS}),
          false
        )
      )
    )
  )`
}

/**
 * The frontend's `displayStatus(d, now) === 'planned'`: not deleted, not an
 * elevator (whose `start_time` is the next maintenance slot, never a planned
 * start), and a `start_time` still ahead. Disjoint from
 * lifecycleEndedPredicate, which never counts a future start as ended unless
 * the row is deleted.
 */
export function lifecyclePlannedPredicate(now: Date): RawBuilder<boolean> {
  return sql<boolean>`(
    disruptions.status <> 'deleted'
    and disruptions.kind <> 'elevator'
    and coalesce(disruptions.start_time > ${now}::timestamptz, false)
  )`
}

/**
 * Any of the given display states, evaluated before count/pagination.
 * `active` is everything neither ended nor planned — the same fall-through
 * as displayStatus. An empty list matches nothing; callers pass `undefined`
 * for "no lifecycle filter".
 */
export function lifecycleStatusPredicate(
  statuses: readonly LifecycleStatus[],
  now: Date,
): RawBuilder<boolean> {
  const ended = lifecycleEndedPredicate(now)
  const planned = lifecyclePlannedPredicate(now)
  const parts = statuses.map((status) =>
    status === 'ended'
      ? ended
      : status === 'planned'
        ? planned
        : sql<boolean>`(not ${ended} and not ${planned})`,
  )
  return parts.length === 0 ? sql<boolean>`false` : sql<boolean>`(${sql.join(parts, sql` or `)})`
}

/**
 * The `lifecycle` list filter as one predicate on `disruptions`, for the
 * count and the page selection of GET /v1/disruptions. Unlike
 * lifecycleStatusPredicate it needs no `lifecycle` join on the outer query.
 *
 * Same result, cheaper to evaluate: a deleted row is `ended` by definition
 * and never `active` or `planned`, so only rows that are not deleted need
 * the lifecycle subquery. Filtering through the outer lateral join made
 * PostgreSQL run that subquery for every row of the history (~450k), of
 * which a few hundred are not deleted.
 *
 * The inner `disruptions` shadows the outer one, so the subquery is
 * uncorrelated and evaluated once per statement.
 *
 * `status = 'active'`, not `<> 'deleted'`: the two are the same (check
 * constraint `disruptions_status_check` allows only these two values), but
 * only the equality can use `disruptions_status_idx` — with the inequality
 * the subquery scanned the whole table on every request.
 */
export function lifecycleFilterPredicate(
  statuses: readonly LifecycleStatus[],
  now: Date,
): RawBuilder<boolean> {
  const notDeletedMatches = sql<boolean>`disruptions.id in (
    select disruptions.id
    from disruptions
    left join lateral ${LIFECYCLE_JOIN} as lifecycle on true
    where disruptions.status = 'active'
      and ${lifecycleStatusPredicate(statuses, now)}
  )`
  // With `ended` every deleted row matches as well. Without it only active
  // rows can match — said explicitly, so the outer scan can use the status
  // index too instead of probing the whole history against the subquery.
  return statuses.includes('ended')
    ? sql<boolean>`(disruptions.status = 'deleted' or ${notDeletedMatches})`
    : sql<boolean>`(disruptions.status = 'active' and ${notDeletedMatches})`
}

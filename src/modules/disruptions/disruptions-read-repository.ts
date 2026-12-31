// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql, type Kysely, type RawBuilder } from 'kysely'

import type {
  DisruptionKind,
  DisruptionStatus,
  LocationPrecision,
} from '../../platform/database/types.js'
import type { DB } from '../../platform/database/types.js'
import type { OperatorRef } from '../shared/reference-dtos.js'
import { extractEventCauses } from './domain/event-cause.js'
import type { EventCause } from './domain/event-cause.js'
import { findRelated, relationWindow } from './domain/related-disruptions.js'
import { isStopNotice, mentionedLines, stopNoticeParent } from './domain/stop-notice-groups.js'
import type {
  RelatedDisruption,
  RelationSubject,
  RelationType,
} from './domain/related-disruptions.js'
import { byLineName, incidentFullTitle } from './domain/incidents.js'
import { dedupeUpdates } from './domain/updates-dedup.js'
import { LIFECYCLE_JOIN, lifecycleFilterPredicate } from './lifecycle-sql.js'
import type { LifecycleStatus } from './lifecycle-sql.js'
import type { ElevatorAttributes } from './provider.js'
import { computeDescriptionOrigins, isEligibleOrigin } from './translation/text-origins.js'
import {
  PUBLIC_TRANSLATION_LANGUAGE,
  UNAVAILABLE,
  loadCurrentTranslations,
  loadHistoryTranslations,
} from './translation/translations-read.js'
import type {
  CurrentTranslationState,
  HistoryTranslationDto,
} from './translation/translations-read.js'
import { loadWatermark } from '../translations/translation-cache-repository.js'
import { toPlainText } from '../../platform/security/html-sanitizer.js'
import { campaignSetEntry, isCampaign } from './domain/campaign.js'
import type { NoticeType } from './domain/disruption-stats.js'
import { noticeTypeExpression } from './notice-type-sql.js'

/**
 * Read-side queries for GET /v1/disruptions and GET /v1/disruptions/{id}.
 * Kept separate from disruptions-repository.ts (the import/write side) —
 * different access patterns (paginated, filtered, joined for display) and
 * different consumers (api/v1/* vs jobs/*).
 *
 * Two guarantees carried over from legacy as mandatory, tested behavior
 * (legacy's ListVsDetailHistoryTest): the list never loads full update history
 * (listDisruptions has no `updates` field at all), and the detail view
 * always includes it, deduplicated (see domain/updates-dedup.ts).
 */

export interface ImpactDto {
  line: string | null
  precision: LocationPrecision
}

/** ADR-0040: a directly related disruption — a display link, never a merge. */
export interface RelatedDisruptionDto {
  id: string
  title: string
  kind: DisruptionKind
  isNews: boolean
  status: DisruptionStatus
  startTime: string | null
  effectiveEndTime: string | null
  sharedLines: string[]
  sharedCauses: EventCause[]
  relation: RelationType
  isStopNotice: boolean
  repeatCount: number
}

export interface CategoryRef {
  id: number
  title: string
  shortName: string | null
}

export interface DisruptionListItem {
  id: string
  provider: string
  operator: OperatorRef
  kind: DisruptionKind
  isNews: boolean
  isStopChange: boolean
  /** ADR-0050: the text is marked by hand as a campaign, not a disruption. */
  isCampaign: boolean
  category: CategoryRef
  title: string
  description: string
  descriptionHtml: string
  status: DisruptionStatus
  startTime: string | null
  endTime: string | null
  resumeTime: string | null
  firstSeenAt: string
  /** Last content/data change (versioned fields incl. times) — never a freshness signal. */
  lastChangedAt: string
  /**
   * Last positive sighting in the source feed (ADR-0035) — see
   * lifecycle-sql.ts. Optional only because a detail cached by an older
   * release may lack it; read as `null` then.
   */
  lastSeenAt?: string | null
  /** Lifecycle-safe expected end over all current members (ADR-0035); `null` = unknown. Optional for the same cache reason. */
  effectiveEndTime?: string | null
  /**
   * When the message TEXT (`description`) last actually changed — unlike
   * `lastChangedAt`, which also moves on a pure end/resume-time refresh
   * (those are part of the content hash, so the ~5-minute Wiener-Linien
   * feed rewrites a version, and bumps last_changed_at, without the text
   * changing). `null` = the text is unchanged since it was first seen, i.e.
   * there is no "Update" to show.
   */
  descriptionChangedAt: string | null
  impacts: ImpactDto[]
  /** Display-only counter, see ADR-0012 — never fed back into status/kind/visibility. */
  confirmationCount: number
  /**
   * Elevator-specific detail (reason/location/station/status/towards) —
   * stored per disruption_impacts row (all rows of one disruption share
   * the same value, see disruptions-repository.ts's replaceImpacts), so it
   * is lifted onto the disruption here rather than duplicated onto every
   * ImpactDto in `impacts`. `null` for every non-elevator disruption.
   *
   * Deliberately on the *list* item, not just the detail: an elevator
   * notice's `title` is only the station name ("Rathaus"), which makes
   * several maintenance windows at one station indistinguishable in any
   * list view. It rides along on the impacts query that the list already
   * runs, so it costs no extra round-trip.
   */
  kindMeta: ElevatorAttributes | null
  /**
   * Internal-only, not part of the public Disruption schema (ADR-0005) —
   * this disruption's own `provider_meta.relatedStops` (RBL numbers,
   * empty for a genuinely line-wide message). Consumed exclusively by
   * `api/v1/disruptions.route.ts` to compute the public, provider-neutral
   * `location_scope`/`affected_stations` fields (ADR-0027) before the raw
   * RBLs are discarded — never itself serialized into a response.
   */
  relatedStopRbls: number[]
  /**
   * Link zur Originalmeldung beim Anbieter (ADR-0042), ungeprüft aus
   * `provider_meta.url`; api/v1 gibt ihn nur als https-URL aus. Optional nur,
   * weil ein Eintrag aus einem älteren Cache ihn nicht trägt — dann `null`.
   */
  sourceUrl?: string | null
  /**
   * Stored machine translation of exactly the German text above, if any
   * (ADR-0034). Optional only because a detail cached by an older release
   * may lack it — read as "unavailable" then.
   */
  translations?: CurrentTranslationState
  /**
   * ADR-0040 related disruptions (same kind, shared line, shared cause,
   * overlapping time). Optional only because a detail cached by an older
   * release may lack it — read as `[]` then.
   */
  related?: RelatedDisruptionDto[]
  /**
   * ADR-0044: set for an active stop notice (Wiener Linien "Störung Kurz"),
   * `null` for everything else. Derived at read time, never stored.
   */
  stopNotice?: StopNoticeDto | null
  /**
   * ADR-0047: the incident this message belongs to, `null` if none.
   * Optional only because an entry cached by an older release lacks it.
   */
  incident?: IncidentDto | null
}

/** ADR-0047: one message of an incident, as shown on the incident page. */
export interface IncidentMemberDto {
  id: string
  title: string
  description: string
  status: DisruptionStatus
  lines: string[]
  startTime: string | null
  firstSeenAt: string
  deletedAt: string | null
  effectiveEndTime: string | null
}

/** ADR-0047: the event several messages belong to. */
export interface IncidentDto {
  /** Slug of the message seen first; every member's own slug stays valid too. */
  id: string
  /** Title without line prefix ("Polizeieinsatz"). */
  title: string
  /** WL title format from all lines ("25, 26: Polizeieinsatz"). */
  fullTitle: string
  lines: string[]
  /** `active` while any member is active. */
  status: DisruptionStatus
  startTime: string
  /** When the last member ended; `null` while one is active. */
  endTime: string | null
  /** In the order they were first seen. */
  disruptions: IncidentMemberDto[]
}

/** ADR-0044: the event a stop notice belongs to and the lines its text names. */
export interface StopNoticeDto {
  /**
   * Public id of the disruption the notice belongs to, else the notice's own
   * id — equal for all notices of one event.
   */
  group: string
  mentionedLines: string[]
}

export interface DisruptionDetail extends DisruptionListItem {
  updates: Array<{
    timestamp: string
    description: string
    translations?: { en?: HistoryTranslationDto }
  }>
}

export interface DisruptionListFilter {
  status?: 'active' | 'deleted' | 'all'
  kind?: DisruptionKind
  provider?: string
  operator?: string
  categoryId?: number
  lineIds?: number[]
  text?: string
  from?: Date
  to?: Date
  /**
   * ADR-0035: keep only disruptions whose frontend displayStatus() is one of
   * these (lifecycle-sql.ts#lifecycleStatusPredicate). Evaluated server-side
   * before count/pagination; `undefined` = no lifecycle filter.
   */
  lifecycle?: readonly LifecycleStatus[]
  /** Reference instant for `lifecycle`; defaults to now (tests pin it). */
  now?: Date
  /**
   * Internal-only, not reachable through GET /v1/disruptions' public query
   * schema (ADR-0005: `provider_meta` must never become part of the
   * filterable public API contract) — used exclusively by the Abfahrtsmonitor
   * disruptions endpoint (api/v1/monitor.route.ts) to narrow an already
   * line-filtered result down to the requesting station.
   *
   * A disruption is kept when its Wiener-Linien-specific
   * `provider_meta.relatedStops` (RBL numbers, see providers/wiener-linien/
   * mapping.ts) is absent/empty — a genuinely line-wide message like "U1:
   * Verspätungen" — OR overlaps this list. A disruption that names OTHER
   * stops' RBLs but none of these is dropped (e.g. a Stephansplatz elevator
   * outage must not show up for Praterstern even though both are on U1).
   */
  relatedStopRbls?: number[]
  /**
   * Skips the separate COUNT query; `totalItems` is then 0 and must not be
   * used. For callers that page by `items.length` only (station disruptions).
   */
  skipTotal?: boolean
  /**
   * Providers to hide entirely, regardless of the `provider`/`operator`
   * filters above — a caller explicitly asking for exactly this provider
   * still gets nothing back. Used by the kill switch of a data source
   * (OEBB_ENABLED, see platform/config/env.ts) to hide it without deleting the already-imported rows.
   */
  excludedProviders?: string[]
  /**
   * Display types (ADR-0054, S8), OR-combined — the same derivation as the
   * statistics (`noticeTypeExpression`) and the frontend filter pills,
   * judged against `now`. `undefined` = every type.
   */
  types?: readonly NoticeType[]
  /**
   * Keeps only disruptions already underway at this instant: `start_time`
   * unknown or not after it. Internal-only (not in the public list query
   * schema) — used by the disruption feeds (api/v1/feeds.route.ts, ADR-0036)
   * to drop announcements whose start is still ahead.
   */
  startedBy?: Date
  /** Internal-only, see `startedBy` — kinds to leave out entirely. */
  excludeKinds?: DisruptionKind[]
  /** Internal-only, see `startedBy` — leaves out news items (`is_news`). */
  excludeNews?: boolean
  /**
   * Internal-only: skip the ADR-0040 related-disruptions lookup and the
   * ADR-0044 stop-notice grouping (one extra
   * query) for callers that never show it — the feeds. Default: loaded.
   */
  withoutRelated?: boolean
  /**
   * ADR-0047: `incident` → one entry per incident. Of the members matching
   * the other filters, the list keeps the one that is active (else ended
   * last); messages without an incident stay as they are.
   */
  group?: 'incident'
  page: number
  perPage: number
}

interface DisruptionRow {
  id: number
  public_id: string
  provider_id: string
  kind: DisruptionKind
  is_news: boolean
  is_stop_change: boolean
  category_id: number
  title: string
  description: string
  description_html: string
  status: DisruptionStatus
  start_time: Date | null
  end_time: Date | null
  resume_time: Date | null
  first_seen_at: Date
  deleted_at: Date | null
  last_changed_at: Date
  last_seen_at: Date | null
  effective_end_time: Date | null
  operator_id: number
  operator_slug: string
  operator_name: string
  category_title: string
  category_short_name: string | null
  confirmation_count: number
  related_stop_rbls: number[] | null
  source_url: string | null
  incident_id: number | string | null
}

const ROW_SELECTION = [
  'disruptions.id as id',
  'disruptions.public_id as public_id',
  'disruptions.provider_id as provider_id',
  'disruptions.kind as kind',
  'disruptions.is_news as is_news',
  'disruptions.is_stop_change as is_stop_change',
  'disruptions.category_id as category_id',
  'disruptions.title as title',
  'disruptions.description as description',
  'disruptions.description_html as description_html',
  'disruptions.status as status',
  'disruptions.start_time as start_time',
  'disruptions.end_time as end_time',
  'disruptions.resume_time as resume_time',
  'disruptions.first_seen_at as first_seen_at',
  'disruptions.deleted_at as deleted_at',
  'disruptions.last_changed_at as last_changed_at',
  'lifecycle.last_seen_at as last_seen_at',
  'lifecycle.effective_end_time as effective_end_time',
  'disruptions.confirmation_count as confirmation_count',
  'operators.id as operator_id',
  'operators.slug as operator_slug',
  'operators.name as operator_name',
  'categories.title as category_title',
  'categories.short_name as category_short_name',
  'disruptions.incident_id as incident_id',
] as const

/**
 * Extracted separately from ROW_SELECTION (a plain column-alias array) since
 * this is a computed jsonb expression, not a column — `->` (not `->>`)
 * keeps the result jsonb so the pg driver deserializes it straight into a
 * JS array of numbers (ADR-0023: relatedStops are numbers, not strings),
 * `null` when the key is absent (a line-wide message).
 */
const RELATED_STOP_RBLS_SELECTION = sql<number[] | null>`
  disruptions.provider_meta -> 'relatedStops'
`.as('related_stop_rbls')

/**
 * Link zur Originalmeldung beim Anbieter, wie ihn der Adapter in
 * `provider_meta.url` ablegt (heute nur ÖBB, providers/oebb/mapping.ts).
 * Wird in api/v1 zum provider-neutralen öffentlichen Feld `source_url`
 * (ADR-0042) — `provider_meta` selbst bleibt kein Vertragsbestandteil.
 */
const SOURCE_URL_SELECTION = sql<string | null>`
  disruptions.provider_meta ->> 'url'
`.as('source_url')

/**
 * ADR-0050: all texts marked as a campaign. A handful of rows, read whole and
 * matched in TypeScript (campaignTitleKey) so SQL and code never disagree on
 * the normalization.
 */
async function loadCampaigns(db: Kysely<DB>): Promise<Set<string>> {
  const rows = await db.selectFrom('campaign_titles').select(['provider_id', 'title_key']).execute()
  return new Set(rows.map((r) => campaignSetEntry(r.provider_id, r.title_key)))
}

function toIso(date: Date | null): string | null {
  return date ? date.toISOString() : null
}

/** Columns computed in the lifecycle subquery can come back as strings from the pg driver. */
function toDate(value: Date | string | null): Date | null {
  return value === null ? null : new Date(value)
}

function toListItem(
  row: DisruptionRow,
  loaded: LoadedImpacts | undefined,
  descriptionChangedAt: Date | undefined,
  translations: CurrentTranslationState | undefined,
  related: RelatedDisruption[] | undefined,
  stopNotice: StopNoticeDto | undefined,
  incident: IncidentDto | undefined,
  campaigns: ReadonlySet<string>,
): DisruptionListItem {
  // Fellow members are on the incident page already; `related` keeps the
  // other events (e.g. stop notices) only.
  const members = new Set(incident?.disruptions.map((m) => m.id) ?? [])
  return {
    id: row.public_id,
    provider: row.provider_id,
    operator: { id: row.operator_id, slug: row.operator_slug, name: row.operator_name },
    kind: row.kind,
    isNews: row.is_news,
    isStopChange: row.is_stop_change,
    isCampaign: isCampaign(campaigns, row.provider_id, row.title),
    category: {
      id: row.category_id,
      title: row.category_title,
      shortName: row.category_short_name,
    },
    title: row.title,
    description: row.description,
    descriptionHtml: row.description_html,
    status: row.status,
    startTime: toIso(row.start_time),
    endTime: toIso(row.end_time),
    resumeTime: toIso(row.resume_time),
    firstSeenAt: row.first_seen_at.toISOString(),
    lastChangedAt: row.last_changed_at.toISOString(),
    lastSeenAt: toIso(toDate(row.last_seen_at)),
    effectiveEndTime: toIso(toDate(row.effective_end_time)),
    descriptionChangedAt: toIso(descriptionChangedAt ?? null),
    impacts: loaded?.impacts ?? [],
    confirmationCount: row.confirmation_count,
    kindMeta: loaded?.kindMeta ?? null,
    relatedStopRbls: row.related_stop_rbls ?? [],
    sourceUrl: row.source_url ?? null,
    translations: translations ?? UNAVAILABLE,
    related: (related ?? []).filter((r) => !members.has(r.publicId)).map(toRelatedDto),
    stopNotice: stopNotice ?? null,
    incident: incident ?? null,
  }
}

interface IncidentMemberRow {
  incident_id: string
  incident_public_id: string
  incident_title: string
  incident_start_time: Date
  public_id: string
  title: string
  description: string
  status: DisruptionStatus
  start_time: Date | null
  first_seen_at: Date
  deleted_at: Date | null
  effective_end_time: Date | string | null
  line_names: string[] | null
}

/**
 * ADR-0047: the incidents of these rows with all their members, in one
 * query. Keyed by incident id (as string — bigint from the driver).
 */
async function loadIncidents(
  db: Kysely<DB>,
  rows: ReadonlyArray<Pick<DisruptionRow, 'incident_id'>>,
  excludedProviders: string[],
): Promise<Map<string, IncidentDto>> {
  const incidentIds = [
    ...new Set(
      rows
        .map((r) => r.incident_id)
        .filter((id) => id !== null)
        .map(String),
    ),
  ]
  const result = new Map<string, IncidentDto>()
  if (incidentIds.length === 0) return result

  let query = db
    .selectFrom('disruptions')
    .innerJoin('incidents', 'incidents.id', 'disruptions.incident_id')
    .leftJoinLateral(LIFECYCLE_JOIN.as('lifecycle'), (join) => join.onTrue())
    .select([
      sql<string>`incidents.id::text`.as('incident_id'),
      'incidents.public_id as incident_public_id',
      'incidents.title as incident_title',
      'incidents.start_time as incident_start_time',
      'disruptions.public_id as public_id',
      'disruptions.title as title',
      'disruptions.description as description',
      'disruptions.status as status',
      'disruptions.start_time as start_time',
      'disruptions.first_seen_at as first_seen_at',
      'disruptions.deleted_at as deleted_at',
      'lifecycle.effective_end_time as effective_end_time',
      sql<string[] | null>`(
        select array_agg(distinct l.name)
        from disruption_impacts di
        join lines l on l.id = di.line_id
        where di.disruption_id = disruptions.id
      )`.as('line_names'),
    ])
    .where(sql<boolean>`disruptions.incident_id = any(${incidentIds}::bigint[])`)
    .orderBy('disruptions.first_seen_at')
    .orderBy('disruptions.id')
  if (excludedProviders.length > 0) {
    query = query.where('disruptions.provider_id', 'not in', excludedProviders)
  }
  const memberRows = (await query.execute()) as IncidentMemberRow[]

  const byIncident = new Map<string, IncidentMemberRow[]>()
  for (const row of memberRows) {
    byIncident.set(row.incident_id, [...(byIncident.get(row.incident_id) ?? []), row])
  }
  for (const [incidentId, members] of byIncident) {
    const first = members[0]!
    const lines = [...new Set(members.flatMap((m) => m.line_names ?? []))].sort(byLineName)
    const active = members.some((m) => m.status === 'active')
    const ends = members.map((m) => m.deleted_at?.getTime() ?? 0)
    result.set(incidentId, {
      id: first.incident_public_id,
      title: first.incident_title,
      fullTitle: incidentFullTitle(first.incident_title, lines),
      lines,
      status: active ? 'active' : 'deleted',
      startTime: new Date(first.incident_start_time).toISOString(),
      endTime: active ? null : new Date(Math.max(...ends)).toISOString(),
      disruptions: members.map((m) => ({
        id: m.public_id,
        title: m.title,
        description: m.description,
        status: m.status,
        lines: [...(m.line_names ?? [])].sort(byLineName),
        startTime: toIso(m.start_time),
        firstSeenAt: m.first_seen_at.toISOString(),
        deletedAt: toIso(m.deleted_at),
        effectiveEndTime: toIso(toDate(m.effective_end_time)),
      })),
    })
  }
  return result
}

function toRelatedDto(related: RelatedDisruption): RelatedDisruptionDto {
  return {
    id: related.publicId,
    title: related.title,
    kind: related.kind,
    isNews: related.isNews,
    status: related.status,
    startTime: toIso(related.startTime),
    effectiveEndTime: toIso(related.effectiveEndTime),
    sharedLines: related.sharedLines,
    sharedCauses: related.sharedCauses,
    relation: related.relation,
    isStopNotice: related.isStopNotice,
    repeatCount: related.repeatCount,
  }
}

/**
 * Lightweight lookup for POST /v1/disruptions/{id}/confirmations — avoids
 * loading the full detail (impacts, version history) just to resolve a
 * slug to its numeric id. `excludedProviders` mirrors `listDisruptions`'s
 * own exclusion (OEBB_ENABLED): a disabled provider's disruption must not
 * be confirmable just because its public_id is still guessable — the same
 * boundary GET /v1/disruptions/{id} already enforces via
 * `findDisruptionByPublicId`.
 */
export async function findDisruptionRefByPublicId(
  db: Kysely<DB>,
  publicId: string,
  excludedProviders: string[] = [],
): Promise<{ id: number; status: DisruptionStatus } | null> {
  let query = db
    .selectFrom('disruptions')
    .select(['id', 'status'])
    .where('public_id', '=', publicId)
  if (excludedProviders.length > 0) {
    query = query.where('provider_id', 'not in', excludedProviders)
  }
  const row = await query.executeTakeFirst()
  return row ?? null
}

interface LoadedImpacts {
  impacts: ImpactDto[]
  kindMeta: ElevatorAttributes | null
}

async function loadImpacts(
  db: Kysely<DB>,
  disruptionIds: number[],
): Promise<Map<number, LoadedImpacts>> {
  const map = new Map<number, LoadedImpacts>()
  if (disruptionIds.length === 0) {
    return map
  }

  const rows = await db
    .selectFrom('disruption_impacts')
    .leftJoin('lines', 'lines.id', 'disruption_impacts.line_id')
    .select([
      'disruption_impacts.disruption_id as disruption_id',
      'disruption_impacts.precision as precision',
      'disruption_impacts.kind_meta as kind_meta',
      'lines.name as line_name',
    ])
    .where('disruption_impacts.disruption_id', 'in', disruptionIds)
    .orderBy('disruption_impacts.sort_order')
    .execute()

  for (const row of rows) {
    const entry = map.get(row.disruption_id) ?? { impacts: [], kindMeta: null }
    entry.impacts.push({ line: row.line_name, precision: row.precision })
    // Every impact row of one disruption carries the same kind_meta (see
    // disruptions-repository.ts's replaceImpacts) — first non-null wins.
    // `kind_meta` is written as a JSON string but the `pg` driver already
    // deserializes jsonb columns back into a plain object on select (see
    // DisruptionImpactsTable's module doc) — no JSON.parse() here. An
    // earlier version of this code called JSON.parse() on the already-
    // parsed object, which crashed every GET /v1/disruptions as soon as
    // any active disruption had a non-null kind_meta ("[object Object]" is
    // not valid JSON — JSON.parse coerces its argument via String() first).
    if (entry.kindMeta === null && row.kind_meta) {
      entry.kindMeta = row.kind_meta as ElevatorAttributes
    }
    map.set(row.disruption_id, entry)
  }
  return map
}

function toRelationSubject(
  row: Omit<RelatedCandidateRow, 'item_id' | 'line_names'>,
  lineNames: readonly string[],
): RelationSubject {
  return {
    publicId: row.public_id,
    title: row.title,
    description: row.description,
    kind: row.kind,
    isNews: row.is_news,
    status: row.status,
    startTime: toDate(row.start_time),
    firstSeenAt: toDate(row.first_seen_at)!,
    deletedAt: toDate(row.deleted_at),
    effectiveEndTime: toDate(row.effective_end_time),
    lastSeenAt: toDate(row.last_seen_at),
    lineNames,
    isStopNotice: isStopNotice({
      providerId: row.provider_id,
      categoryId: row.category_id,
      isNews: row.is_news,
    }),
  }
}

interface RelatedCandidateRow {
  item_id: string | number
  public_id: string
  title: string
  description: string
  kind: DisruptionKind
  is_news: boolean
  provider_id: string
  category_id: number
  status: DisruptionStatus
  start_time: Date | null
  first_seen_at: Date
  deleted_at: Date | null
  effective_end_time: Date | string | null
  last_seen_at: Date | string | null
  line_names: string[] | null
}

/**
 * ADR-0044: event and mentioned lines for the active stop notices among
 * `rows`. The event comes from `parents` (loadRelated, stopNoticeParent): the
 * public id of the disruption the notice belongs to, else the notice's own
 * id. Needs only the known line names beyond that — one small query, and only
 * when the page holds an active notice.
 */
async function loadStopNotices(
  db: Kysely<DB>,
  rows: DisruptionRow[],
  parents: Map<number, string>,
  excludedProviders: string[],
): Promise<Map<string, StopNoticeDto>> {
  const result = new Map<string, StopNoticeDto>()
  const wanted = rows.filter(
    (row) =>
      row.status === 'active' &&
      isStopNotice({
        providerId: row.provider_id,
        categoryId: row.category_id,
        isNews: row.is_news,
      }),
  )
  if (wanted.length === 0 || excludedProviders.includes('wiener-linien')) {
    return result
  }

  const lineRows = await db
    .selectFrom('lines')
    .select('name')
    .where('deleted', '=', false)
    .execute()
  const knownLines = new Set(lineRows.map((line) => line.name.trim().toUpperCase()))

  for (const row of wanted) {
    result.set(String(row.id), {
      group: parents.get(row.id) ?? row.public_id,
      mentionedLines: mentionedLines(row.title, knownLines),
    })
  }
  return result
}

/**
 * ADR-0040: related disruptions for a page of rows in ONE query, with a
 * constant number of parameters (arrays via unnest, never an IN list —
 * issue #27). SQL narrows the candidates (same kind, a shared line, a
 * coarse superset of the time window, not a disabled provider); the
 * deciding rule — shared cause, exact window — is the pure findRelated.
 *
 * Deliberately independent of the list's own filters: a related disruption
 * may lie on another page or outside the lifecycle filter.
 *
 * Also returns, for each stop notice among `rows`, the disruption it belongs
 * to (stopNoticeParent, ADR-0044) — from the same candidates.
 */
async function loadRelated(
  db: Kysely<DB>,
  rows: DisruptionRow[],
  impactsById: Map<number, LoadedImpacts>,
  excludedProviders: string[],
): Promise<{ related: Map<number, RelatedDisruption[]>; parents: Map<number, string> }> {
  const result = new Map<number, RelatedDisruption[]>()
  const parents = new Map<number, string>()
  // Keyed by String(id): bigint ids come back from pg as strings, while
  // callers look the result up by the row's own id value.
  const subjects = new Map<string, { rowId: number; subject: RelationSubject }>()
  for (const row of rows) {
    const lineNames = (impactsById.get(row.id)?.impacts ?? [])
      .map((impact) => impact.line)
      .filter((line): line is string => line !== null)
    const subject = toRelationSubject(row, lineNames)
    // Without a line nothing can be related. Without a recognised cause only
    // the phase rule can link (same start, title and lines), and that needs
    // a start time — skip the candidate search for everything else.
    if (lineNames.length === 0) continue
    if (extractEventCauses(subject).causes.size === 0 && row.start_time === null) continue
    subjects.set(String(row.id), { rowId: row.id, subject })
  }
  if (subjects.size === 0) return { related: result, parents }

  const ids = [...subjects.keys()]
  const windows = ids.map((id) => relationWindow(subjects.get(id)!.subject))
  const lowers = windows.map((w) => new Date(w.from).toISOString())
  const uppers = windows.map((w) => (Number.isFinite(w.to) ? new Date(w.to).toISOString() : null))

  // First the (item, candidate) pairs, then the columns and the lifecycle
  // for those few. The open side of the window runs as index scans on
  // (kind, deleted_at) per item; the UNION keeps the planner from flattening
  // it into one join over the whole history, which compared every item with
  // every disruption of its kind and grew with the history (~2.5 s per list
  // page). Together the three branches are the same rule as
  // before: not deleted, or deleted without a time, or deleted no earlier
  // than the item's begin (`status` only knows 'active' and 'deleted').
  // JIT off for this statement only (SET LOCAL ends with the transaction).
  // The planner cannot know how narrow a per-item `deleted_at >= lower_bound`
  // is and prices each branch at a third of the history; that inflated cost
  // crosses jit_above_cost, and compiling the plan took ~0.5 s locally, far
  // longer than running it (~0.1 s for a page of 100).
  const candidates = await db.transaction().execute(async (trx) => {
    await sql`set local jit = off`.execute(trx)
    return sql<RelatedCandidateRow>`
    with pairs as materialized (
      select i.item_id, c.id as candidate_id
      from unnest(${ids}::bigint[], ${lowers}::timestamptz[], ${uppers}::timestamptz[])
        as i(item_id, lower_bound, upper_bound)
      join disruptions d on d.id = i.item_id
      cross join lateral (
        select array_agg(a.line_id) as line_ids
        from disruption_impacts a
        where a.disruption_id = d.id
      ) as item_lines
      cross join lateral (
        select o.id, o.start_time, o.first_seen_at, o.provider_id from disruptions o
          where o.status = 'active' and o.kind = d.kind
        union
        select o.id, o.start_time, o.first_seen_at, o.provider_id from disruptions o
          where o.kind = d.kind and o.deleted_at is null
        union
        select o.id, o.start_time, o.first_seen_at, o.provider_id from disruptions o
          where o.kind = d.kind and o.deleted_at >= i.lower_bound
      ) as c
      where c.id <> d.id
        and coalesce(c.start_time, c.first_seen_at)
          <= coalesce(i.upper_bound, 'infinity'::timestamptz)
        and c.provider_id <> all(${excludedProviders}::text[])
        -- A shared line. As an array overlap on a scalar subquery, not EXISTS:
        -- the planner turns EXISTS into a semi join and, misjudging the
        -- window's size, hashes all impacts of the item's lines per item.
        and (
          select array_agg(b.line_id)
          from disruption_impacts b
          where b.disruption_id = c.id
        ) && item_lines.line_ids
    )
    select
      pairs.item_id,
      disruptions.public_id,
      disruptions.title,
      disruptions.description,
      disruptions.kind,
      disruptions.is_news,
      disruptions.provider_id,
      disruptions.category_id,
      disruptions.status,
      disruptions.start_time,
      disruptions.first_seen_at,
      disruptions.deleted_at,
      lifecycle.effective_end_time,
      lifecycle.last_seen_at,
      (
        select array_agg(distinct l.name)
        from disruption_impacts di
        join lines l on l.id = di.line_id
        where di.disruption_id = disruptions.id
      ) as line_names
    from pairs
    join disruptions on disruptions.id = pairs.candidate_id
    left join lateral ${LIFECYCLE_JOIN} as lifecycle on true
  `.execute(trx)
  })

  const candidatesByItem = new Map<string, RelationSubject[]>()
  for (const candidate of candidates.rows) {
    const itemId = String(candidate.item_id)
    const list = candidatesByItem.get(itemId) ?? []
    list.push(toRelationSubject(candidate, candidate.line_names ?? []))
    candidatesByItem.set(itemId, list)
  }
  for (const [id, { rowId, subject }] of subjects) {
    const candidatesOfItem = candidatesByItem.get(id) ?? []
    const related = findRelated(subject, candidatesOfItem)
    if (related.length > 0) result.set(rowId, related)
    if (subject.isStopNotice) {
      const parent = stopNoticeParent(subject, candidatesOfItem)
      if (parent !== null) parents.set(rowId, parent)
    }
  }
  return { related: result, parents }
}

/**
 * Latest moment each disruption's description actually changed, derived from
 * its version history: the newest version whose text differs from the
 * version before it. Whitespace-only differences don't count (same rule as
 * the frontend's history de-duplication) and an A -> B -> A sequence still
 * counts as a change, since each step differs from its predecessor.
 * Disruptions whose text never changed are simply absent from the map.
 */
async function loadDescriptionChangedAt(
  db: Kysely<DB>,
  disruptionIds: number[],
): Promise<Map<number, Date>> {
  const map = new Map<number, Date>()
  if (disruptionIds.length === 0) {
    return map
  }

  // Must match the frontend's `\s` (disruptionEntries.ts `normalize()`)
  // exactly, or a feed swapping an ordinary space for `&nbsp;` compares
  // unequal here while looking unchanged there, recreating the false
  // "Update" label this field exists to prevent. POSIX `[[:space:]]` alone
  // doesn't cover JS's `\s`, which also matches U+00A0 and the other
  // Unicode space separators below, spelled out via Postgres's own ARE
  // `\uwxyz` regex escape (exactly 4 hex digits — Postgres has no PCRE-style
  // `\x{...}`) rather than a JS `\uXXXX` escape or the literal character:
  // the backslash is doubled here so it reaches Postgres unchanged, as a
  // bound parameter, instead of being cooked away by the template literal
  // or, for a literal character, tripping `no-irregular-whitespace`.
  const WHITESPACE_CLASS =
    '[[:space:]\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]+'
  const normalized = sql<string>`btrim(regexp_replace(description, ${WHITESPACE_CLASS}, ' ', 'g'))`
  const versions = db
    .selectFrom('disruption_versions')
    .select([
      'disruption_id',
      'valid_from',
      normalized.as('text'),
      sql<
        string | null
      >`lag(${normalized}) over (partition by disruption_id order by version_no)`.as(
        'previous_text',
      ),
    ])
    .where('disruption_id', 'in', disruptionIds)
    .as('versions')

  const rows = await db
    .selectFrom(versions)
    .select([
      'versions.disruption_id as disruption_id',
      sql<Date>`max(versions.valid_from)`.as('changed_at'),
    ])
    .where(
      sql<boolean>`versions.previous_text is not null and versions.previous_text <> versions.text`,
    )
    .groupBy('versions.disruption_id')
    .execute()

  for (const row of rows) {
    map.set(row.disruption_id, row.changed_at)
  }
  return map
}

/**
 * Station scope (ADR-0023/0027): keeps a disruption that EITHER directly
 * names one of the station's own RBLs (regardless of line — a
 * station-specific message need not resolve to any line at all, e.g. an
 * elevator POI with relatedStops but no relatedLines, see
 * providers/wiener-linien/mapping.ts's mapNewsFeed), OR names no specific
 * stop at all and matches one of the given lines (genuinely line-wide).
 * Requiring the line match unconditionally (the previous, separate
 * `.where()` calls were ANDed) silently dropped the first case — PR review
 * finding.
 *
 * Shared by the Abfahrtsmonitor's station disruptions
 * (`DisruptionListFilter.relatedStopRbls`) and the statistics endpoint's
 * `station_id` filter (ADR-0043), so both answer "which disruptions concern
 * this station" identically. Reads Wiener-Linien `provider_meta` only here,
 * server-side — never as a public filter (ADR-0005).
 */
export function stationScopePredicate(
  rbls: readonly number[],
  lineIds: readonly number[],
): RawBuilder<boolean> {
  const hasRblMatch = sql<boolean>`
    exists (
      select 1 from jsonb_array_elements_text(disruptions.provider_meta -> 'relatedStops') as rs(val)
      where rs.val::int = any(${[...rbls]}::int[])
    )
  `
  // An elevator outage is, by its own nature (ElevatorAttributes.station),
  // always about one specific physical location — never genuinely
  // line-wide. Empty `relatedStops` on one is a data gap in the feed
  // entry itself (confirmed live, e.g. "u1-u2-u4-karlsplatz"), not a
  // signal that it applies everywhere U1/U2/U4 stop. Treating it as
  // line-wide here surfaced a real Karlsplatz-only elevator outage at
  // every unrelated station on those lines (reported). Excluding
  // `kind = 'elevator'` from this branch fails closed instead — such an
  // outage stays visible on the line-level views (home page, /linie/
  // [slug]'s own line_ids-only filter), just not falsely attributed to a
  // station it never named.
  const isLineWide = sql<boolean>`
    disruptions.kind != 'elevator' and not exists (
      select 1 from jsonb_array_elements_text(disruptions.provider_meta -> 'relatedStops') as rs(val)
    )
  `
  const onLines = sql<boolean>`
    disruptions.id in (
      select disruption_id from disruption_impacts
      where line_id = any(${lineIds.length > 0 ? [...lineIds] : [-1]}::int[])
    )
  `
  return sql<boolean>`((${hasRblMatch}) or ((${isLineWide}) and (${onLines})))`
}

/**
 * Sort order of the list, applied in this sequence:
 *
 * 1. Elevator outages sort after every other kind (requested:
 *    "Aufzugsstörungen sollen nicht bevorzugt weiter oben angezeigt
 *    werden") — their `start_time` is Wiener Linien's next scheduled
 *    repair-slot window, not the outage's actual start (mirrors legacy's
 *    own import_news.php mapping 1:1, see ADR history), so it is routinely
 *    a future or entirely absent timestamp that would otherwise float to
 *    the top of a start_time-ordered list.
 * 2. A disruption whose start_time is still in the future (an
 *    announcement, not something happening yet — see ADR-0016) sorts after
 *    everything already underway, for the same reason: a plain
 *    `start_time desc` would otherwise put "änderungen ab Herbst 2028"
 *    above a disruption that started five minutes ago. `false` (already
 *    started) sorts before `true` in Postgres' boolean ordering — no
 *    explicit ASC/DESC needed. An unknown start_time makes the expression
 *    NULL, which sorts after both.
 * 3. Within each group, Postgres' plain `DESC` defaults to NULLS FIRST —
 *    `NULLS LAST` keeps disruptions with an unknown start_time from still
 *    jumping the queue inside their own group.
 * 4. `id desc` as the unique tie-breaker, so paging is stable.
 */
const LIST_ORDER = [
  sql`(disruptions.kind = 'elevator')`,
  sql`(disruptions.start_time > now())`,
  sql`disruptions.start_time desc nulls last`,
  sql`disruptions.id desc`,
] as const

export async function listDisruptions(
  db: Kysely<DB>,
  filter: DisruptionListFilter,
): Promise<{ items: DisruptionListItem[]; totalItems: number }> {
  // Filtered set without the lifecycle join: count and page selection never
  // need its columns; the `lifecycle` filter brings its own subquery
  // (lifecycleFilterPredicate).
  let query = db
    .selectFrom('disruptions')
    .innerJoin('operators', 'operators.id', 'disruptions.operator_id')
    .innerJoin('categories', 'categories.id', 'disruptions.category_id')

  const status = filter.status ?? 'active'
  if (status !== 'all') {
    query = query.where('disruptions.status', '=', status)
  }
  if (filter.kind) {
    query = query.where('disruptions.kind', '=', filter.kind)
  }
  if (filter.provider) {
    query = query.where('disruptions.provider_id', '=', filter.provider)
  }
  if (filter.operator) {
    query = query.where('operators.slug', '=', filter.operator)
  }
  if (filter.excludedProviders && filter.excludedProviders.length > 0) {
    query = query.where('disruptions.provider_id', 'not in', filter.excludedProviders)
  }
  if (filter.types && filter.types.length > 0) {
    query = query.where(
      sql<boolean>`(${noticeTypeExpression(filter.now ?? new Date())}) = any(${[...filter.types]}::text[])`,
    )
  }
  if (filter.categoryId !== undefined) {
    query = query.where('disruptions.category_id', '=', filter.categoryId)
  }
  if (filter.text) {
    // `%`/`_` sind Teil des gesuchten Texts, keine Platzhalter. Ohne
    // Maskierung machte `text=%_%_%…` aus der Teilstringsuche ein teures
    // Muster. Backslash ist PostgreSQLs Standard-Escape-Zeichen für LIKE.
    query = query.where('disruptions.title', 'ilike', `%${filter.text.replace(/[\\%_]/g, '\\$&')}%`)
  }
  if (filter.from) {
    const from = filter.from
    query = query.where((eb) =>
      eb.or([eb('disruptions.deleted_at', '>', from), eb('disruptions.status', '=', 'active')]),
    )
  }
  if (filter.to) {
    query = query.where('disruptions.start_time', '<', filter.to)
  }
  if (filter.startedBy) {
    const startedBy = filter.startedBy
    query = query.where((eb) =>
      eb.or([
        eb('disruptions.start_time', 'is', null),
        eb('disruptions.start_time', '<=', startedBy),
      ]),
    )
  }
  if (filter.excludeKinds && filter.excludeKinds.length > 0) {
    query = query.where('disruptions.kind', 'not in', filter.excludeKinds)
  }
  if (filter.excludeNews) {
    query = query.where('disruptions.is_news', '=', false)
  }
  if (filter.relatedStopRbls !== undefined) {
    // Combined with lineIds (always given together — only the monitor
    // station-disruptions endpoint sets this), see stationScopePredicate.
    query = query.where(stationScopePredicate(filter.relatedStopRbls, filter.lineIds ?? []))
  } else if (filter.lineIds && filter.lineIds.length > 0) {
    const lineIds = filter.lineIds
    query = query.where('disruptions.id', 'in', (eb) =>
      eb.selectFrom('disruption_impacts').select('disruption_id').where('line_id', 'in', lineIds),
    )
  }

  if (filter.lifecycle) {
    query = query.where(lifecycleFilterPredicate(filter.lifecycle, filter.now ?? new Date()))
  }

  if (filter.group === 'incident') {
    // One row per incident among the rows matching every filter above: the
    // active member, else the one that ended last. Only incident members go
    // through the window, a few dozen rows even for `status=all`.
    const members = query
      .where('disruptions.incident_id', 'is not', null)
      .select([
        'disruptions.id as id',
        'disruptions.incident_id as incident_id',
        'disruptions.status as status',
        'disruptions.deleted_at as deleted_at',
        'disruptions.first_seen_at as first_seen_at',
      ])
    const representatives = sql<number>`(
      select r.id from (
        select m.id, row_number() over (
          partition by m.incident_id
          order by (m.status = 'active') desc, m.deleted_at desc nulls first,
                   m.first_seen_at desc, m.id desc
        ) as rn
        from (${members}) m
      ) r
      where r.rn = 1
    )`
    query = query.where((eb) =>
      eb.or([
        eb('disruptions.incident_id', 'is', null),
        eb('disruptions.id', 'in', representatives),
      ]),
    )
  }

  let totalItems = 0
  if (!filter.skipTotal) {
    const countResult = await query
      .select(({ fn }) => fn.count<string>('disruptions.id').as('count'))
      .executeTakeFirst()
    totalItems = Number(countResult?.count ?? 0)
  }

  // Two steps in one statement: pick the ids of the page first, then load
  // the full rows for exactly those. Sorting the whole filtered set with all
  // its columns (texts, HTML) spilled to disk for `status=all` (external
  // merge sort; with 450k synthetic rows about 1.2 s per page, now about
  // 0.15 s); sorting ids and sort keys alone is a top-N heapsort in memory.
  const offset = (filter.page - 1) * filter.perPage
  let pageIds = query.select('disruptions.id')
  for (const order of LIST_ORDER) {
    pageIds = pageIds.orderBy(order)
  }
  pageIds = pageIds.limit(filter.perPage).offset(offset)

  let pageQuery = db
    .selectFrom('disruptions')
    .innerJoin('operators', 'operators.id', 'disruptions.operator_id')
    .innerJoin('categories', 'categories.id', 'disruptions.category_id')
    .leftJoinLateral(LIFECYCLE_JOIN.as('lifecycle'), (join) => join.onTrue())
    .where('disruptions.id', 'in', pageIds)
    .select(ROW_SELECTION)
    .select(RELATED_STOP_RBLS_SELECTION)
    .select(SOURCE_URL_SELECTION)
  // Same order again: `IN` does not keep the order of the subquery.
  for (const order of LIST_ORDER) {
    pageQuery = pageQuery.orderBy(order)
  }
  const rows = await pageQuery.execute()

  // Independent of each other — one round trip of latency instead of three.
  const [impactsByDisruptionId, descriptionChangedAtById, translationsById] = await Promise.all([
    loadImpacts(
      db,
      rows.map((row) => row.id),
    ),
    loadDescriptionChangedAt(
      db,
      rows.map((row) => row.id),
    ),
    loadCurrentTranslations(
      db,
      rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        title: row.title,
        descriptionHtml: row.description_html,
      })),
    ),
  ])
  // Display links only — the feeds need neither `related` nor `stop_notice`.
  const { related: relatedById, parents } = filter.withoutRelated
    ? { related: new Map<number, RelatedDisruption[]>(), parents: new Map<number, string>() }
    : await loadRelated(db, rows, impactsByDisruptionId, filter.excludedProviders ?? [])
  const stopNoticesById = filter.withoutRelated
    ? new Map<string, StopNoticeDto>()
    : await loadStopNotices(db, rows, parents, filter.excludedProviders ?? [])
  const incidentsById = await loadIncidents(db, rows, filter.excludedProviders ?? [])
  const campaigns = await loadCampaigns(db)
  const items = rows.map((row) =>
    toListItem(
      row,
      impactsByDisruptionId.get(row.id),
      descriptionChangedAtById.get(row.id),
      translationsById.get(String(row.id)),
      relatedById.get(row.id),
      stopNoticesById.get(String(row.id)),
      row.incident_id === null ? undefined : incidentsById.get(String(row.incident_id)),
      campaigns,
    ),
  )

  return { items, totalItems }
}

export async function findDisruptionByPublicId(
  db: Kysely<DB>,
  publicId: string,
  excludedProviders: string[] = [],
): Promise<DisruptionDetail | null> {
  const row = await db
    .selectFrom('disruptions')
    .innerJoin('operators', 'operators.id', 'disruptions.operator_id')
    .innerJoin('categories', 'categories.id', 'disruptions.category_id')
    .leftJoinLateral(LIFECYCLE_JOIN.as('lifecycle'), (join) => join.onTrue())
    .select(ROW_SELECTION)
    .select(RELATED_STOP_RBLS_SELECTION)
    .select(SOURCE_URL_SELECTION)
    .where('disruptions.public_id', '=', publicId)
    .executeTakeFirst()

  if (!row || excludedProviders.includes(row.provider_id)) {
    return null
  }

  const impactsByDisruptionId = await loadImpacts(db, [row.id])
  const descriptionChangedAtById = await loadDescriptionChangedAt(db, [row.id])
  const translationsById = await loadCurrentTranslations(db, [
    { id: row.id, kind: row.kind, title: row.title, descriptionHtml: row.description_html },
  ])
  const { related: relatedById, parents } = await loadRelated(
    db,
    [row],
    impactsByDisruptionId,
    excludedProviders,
  )
  const stopNoticesById = await loadStopNotices(db, [row], parents, excludedProviders)
  const incidentsById = await loadIncidents(db, [row], excludedProviders)
  const campaigns = await loadCampaigns(db)
  const listItem = toListItem(
    row,
    impactsByDisruptionId.get(row.id),
    descriptionChangedAtById.get(row.id),
    translationsById.get(String(row.id)),
    relatedById.get(row.id),
    stopNoticesById.get(String(row.id)),
    row.incident_id === null ? undefined : incidentsById.get(String(row.incident_id)),
    campaigns,
  )

  // All versions, including version 1: the origin of an update's text
  // (machine-translation eligibility, ADR-0034) may lie in version 1.
  const allVersions = await db
    .selectFrom('disruption_versions')
    .select(['id', 'version_no', 'valid_from', 'description'])
    .where('disruption_id', '=', row.id)
    .execute()
  // version_no > 1: the initial creation snapshot is not itself an
  // "update" — mirrors legacy's traffic_info_update, which only records
  // changes after creation, never the creation itself.
  const versionRows = allVersions.filter((version) => version.version_no > 1)

  const deduped = dedupeUpdates(
    versionRows.map((version) => ({
      versionId: String(version.id),
      timestampSeconds: Math.floor(version.valid_from.getTime() / 1000),
      description: version.description,
    })),
  )

  const watermark = deduped.length > 0 ? await loadWatermark(db, PUBLIC_TRANSLATION_LANGUAGE) : null
  const origins = computeDescriptionOrigins(
    allVersions.map((version) => ({
      id: version.id,
      versionNo: version.version_no,
      validFrom: version.valid_from,
      description: version.description,
    })),
  )
  const historyTranslations =
    watermark === null
      ? new Map<string, HistoryTranslationDto>()
      : await loadHistoryTranslations(
          db,
          deduped.map((update) => {
            const origin = origins.get(update.versionId)
            return {
              ref: update.versionId,
              description: update.description,
              eligible: origin !== undefined && isEligibleOrigin(origin, watermark),
            }
          }),
        )

  // An update entry repeating exactly the current German text shares the
  // current translation (plain text derived from its HTML, as for the
  // current `description`) — so a pure time refresh needs no translation of
  // its own. Still only for an entry whose own text is post-activation.
  const currentEn =
    listItem.translations?.availability === 'available' ? listItem.translations.en : undefined
  const fallbackFor = (update: (typeof deduped)[number]): HistoryTranslationDto | undefined => {
    const origin = origins.get(update.versionId)
    if (
      !currentEn ||
      update.description !== listItem.description ||
      !origin ||
      !isEligibleOrigin(origin, watermark)
    ) {
      return undefined
    }
    return { description: toPlainText(currentEn.descriptionHtml), provenance: currentEn.provenance }
  }

  return {
    ...listItem,
    updates: deduped.map((update) => {
      const en = historyTranslations.get(update.versionId) ?? fallbackFor(update)
      return {
        timestamp: new Date(update.timestampSeconds * 1000).toISOString(),
        description: update.description,
        translations: en ? { en } : {},
      }
    }),
  }
}

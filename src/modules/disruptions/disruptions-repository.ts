// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely, Selectable, Transaction } from 'kysely'

import type {
  DB,
  DisruptionStatus,
  DisruptionVersionsTable,
  DisruptionsTable,
} from '../../platform/database/types.js'
import { formatDisruptionDeletionGuardMessage } from '../../platform/notifications/deletion-guard-summary.js'
import type { DeletionGuardSummary } from '../../platform/notifications/deletion-guard-summary.js'
import { listModes, upsertLineByName } from '../lines/lines-repository.js'
import type { ModeRow } from '../lines/lines-repository.js'
import {
  GROUPING_KEY_V2_PREFIX,
  computeContentHash,
  computeGroupingKey,
  computeLegacyGroupingKey,
  parseGroupingKey,
} from './domain/content-hash.js'
import { isDeletionSafe } from './domain/deletion-guard.js'
import { planMissingTermination } from './domain/expected-expiry.js'
import { planMemberPresence } from './domain/member-lifecycle.js'
import type { MemberPresence, MemberState } from './domain/member-lifecycle.js'
import {
  countDuplicates,
  isLongRunningNoticeText,
  planConsolidation,
} from './domain/duplicate-consolidation.js'
import type { ConsolidationCandidate } from './domain/duplicate-consolidation.js'
import {
  assessExternalIdContinuity,
  hasMemberContentChanged,
} from './domain/external-id-continuity.js'
import type { MemberPresenceState } from './domain/external-id-continuity.js'
import { isWordIdenticalResumption } from './domain/word-identical-resumption.js'
import { assessEventIdentity, eventLineSet } from './domain/event-cause.js'
import type { EventContent } from './domain/event-cause.js'
import { isStopNotice } from './domain/stop-notice-groups.js'
import { planHistorySplit } from './domain/history-contamination.js'
import type { HistorySplitPlan, HistoryVersion } from './domain/history-contamination.js'
import { legacyKeyExternalIds, resolveGroupSplitDecisions } from './domain/group-split.js'
import type { PersistedGroupMember } from './domain/group-split.js'
import { pickGroupRepresentative } from './domain/group-representative.js'
import { planGrouping } from './domain/grouping.js'
import type { ExistingGroup, NewEntry } from './domain/grouping.js'
import { CLASSIFIER_VERSION, classifyDisruptionKind } from './domain/kind-classifier.js'
import { countChanged, planReclassification } from './domain/reclassification.js'
import type {
  ReclassificationCandidate,
  ReclassificationOutcome,
} from './domain/reclassification.js'
import { classifyLineMode } from '../lines/mode-classifier.js'
import { buildSlugPrefixV3, randomSlugCode, SLUG_V3_PATTERN } from './domain/slug.js'
import { mergeIncidentPhases } from './incident-phase-merge-repository.js'
import { assignIncidents } from './incident-repository.js'
import { normalizeEntry } from './normalizer.js'
import type { NormalizedEntry } from './normalizer.js'
import type { ElevatorAttributes, RawDisruptionFeedEntry } from './provider.js'

/**
 * Persistence for the Wiener-Linien vertical slice: matches incoming
 * normalized feed entries against existing Disruptions via
 * ExternalReference, applies the grouping/dedup decision (domain/
 * grouping.ts) for genuinely new entries, versions content changes
 * (domain/content-hash.ts's contentHash gate), and deletion-guards
 * termination of disruptions missing from the current feed
 * (domain/deletion-guard.ts) — see the original rebuild plan's Phase 2
 * "Deduplizierung -> PostgreSQL" step and its acceptance criteria
 * (idempotent reimport, no spurious versions, no mass-deletion on a
 * broken feed).
 *
 * The whole batch runs in one transaction: a partial import (some
 * disruptions updated, others not, on a crash mid-run) would leave the
 * dataset in a state no single feed snapshot ever produced.
 */

export interface MediaToPersist {
  filename: string
  sourceUrl: string
  bytes: Buffer
  contentType: string
}

export interface ImportEntry {
  normalized: NormalizedEntry
  media?: MediaToPersist[]
}

export type CategoryScope = 'traffic' | 'news'

export interface ImportBatchParams {
  providerId: string
  operatorId: number
  categoryScope: CategoryScope
  /** From RawFeedBatch.applyGrouping — see modules/disruptions/provider.ts. */
  applyGrouping: boolean
  entries: ImportEntry[]
  /** Pre-fetched once per job run (not per-entry) — see modules/lines/lines-repository.ts's listModes(). */
  modes: ModeRow[]
  importRunId: number
  /**
   * Escape hatch for a deliberate, one-time reconciliation run — e.g. right
   * after a from-scratch historical migration whose "active" rows reflect
   * an old snapshot rather than today's feed, which the guard's normal 50%
   * threshold (domain/deletion-guard.ts) would otherwise correctly refuse
   * as looking like a broken feed. Left undefined in every normal run, so
   * the safe built-in default always applies unless explicitly overridden
   * — see env.ts's DELETION_GUARD_MAX_RATIO for how this gets set.
   */
  deletionGuardMaxRatio?: number
  /**
   * The instant every time-based decision of this batch is judged against
   * (ADR-0024 continuity, expected expiry). Defaults to now; only tests
   * pass it.
   */
  observedAt?: Date
}

export interface ImportBatchResult {
  created: number
  changed: number
  unchanged: number
  terminated: number
  /** Duplicate rows folded into a canonical one — see consolidateDuplicateDisruptions. */
  merged: number
  /** Concluded incident phases folded into the active phase — see incident-phase-merge-repository.ts. */
  phasesMerged: number
  /** Disruptions whose incident changed (ADR-0047) — see incident-repository.ts. */
  incidentsAssigned: number
  /** Terminated because every current member's own effective end had passed — see domain/expected-expiry.ts. */
  expectedExpired: number
  /**
   * Missing from an accepted snapshot but kept active for now: at least one
   * member is only pending (first accepted miss) — negative member knowledge
   * needs two consecutive accepted snapshots (ADR-0035).
   */
  pendingMissing: number
  deletionGuardBlocked: boolean
  deletionGuardMessage: string | null
  /** The numbers behind a blocked termination guard; `null` when it did not block (or only consolidation did). */
  deletionGuard: DeletionGuardSummary | null
}

export const NEWS_SCOPE_CATEGORY_IDS = [-1, 13296]

export async function resolveLineIds(
  trx: Transaction<DB>,
  operatorId: number,
  modes: ModeRow[],
  lineNames: string[],
): Promise<Map<string, number>> {
  const lineIdByName = new Map<string, number>()
  for (const name of lineNames) {
    const modeId = classifyLineMode(name, modes)
    const lineId = await upsertLineByName(trx, operatorId, name, modeId)
    lineIdByName.set(name, lineId)
  }
  return lineIdByName
}

function toLineIds(names: string[], lineIdByName: Map<string, number>): number[] {
  const ids: number[] = []
  for (const name of names) {
    const id = lineIdByName.get(name)
    if (id !== undefined) {
      ids.push(id)
    }
  }
  return ids
}

/** Replaces a disruption's line-based impacts wholesale — small counts, simplest correct approach. */
async function replaceImpacts(
  trx: Transaction<DB>,
  disruptionId: number,
  lineIds: number[],
  kindMeta: ElevatorAttributes | null,
): Promise<void> {
  await trx.deleteFrom('disruption_impacts').where('disruption_id', '=', disruptionId).execute()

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
    // No resolvable line, but there's kind-specific metadata to keep
    // (e.g. an elevator's reason/location) — one precision='unknown'
    // impact row carries it. Never invents a 'stop' impact (ADR-0004):
    // Phase 2 has no static stop data (see docs/ROADMAP.md scope note).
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

async function persistMedia(
  trx: Transaction<DB>,
  disruptionId: number,
  media: MediaToPersist[] | undefined,
): Promise<void> {
  if (!media || media.length === 0) {
    return
  }
  // filename is derived deterministically from the source URL (media-
  // store.ts's urlCacheKey), so a re-import of an unchanged disruption
  // conflicts on the SAME (disruption_id, filename) row every time — that
  // includes every row that predates the 20260917100000 migration, whose
  // bytes/content_type are still NULL. `doNothing()` here would leave
  // those NULL forever (GET /v1/media/:filename keeps 404ing on every
  // already-mirrored image) and would also freeze in stale bytes if
  // Wiener Linien ever replaces an image at the same URL — refresh the
  // row instead.
  await trx
    .insertInto('disruption_media')
    .values(
      media.map((m) => ({
        disruption_id: disruptionId,
        filename: m.filename,
        source_url: m.sourceUrl,
        bytes: m.bytes,
        content_type: m.contentType,
      })),
    )
    .onConflict((oc) =>
      oc.columns(['disruption_id', 'filename']).doUpdateSet((eb) => ({
        source_url: eb.ref('excluded.source_url'),
        bytes: eb.ref('excluded.bytes'),
        content_type: eb.ref('excluded.content_type'),
      })),
    )
    .execute()
}

async function generateUniqueSlug(
  trx: Transaction<DB>,
  input: { lineNames: string[]; title: string; providerId: string; firstSeenAt: Date },
  random?: (max: number) => number,
): Promise<string> {
  // ADR-0051: every new Disruption gets a v3 slug; existing ones keep theirs.
  // The code is unique across v3 slugs (partial unique index, migration
  // 20261205130000); on the rare collision it is drawn again. The lookup
  // repeats the index predicate so Postgres can use the index.
  const prefix = buildSlugPrefixV3(input)
  for (let attempt = 0; attempt < MAX_SLUG_CODE_ATTEMPTS; attempt++) {
    const code = randomSlugCode(random)
    const taken = await trx
      .selectFrom('disruptions')
      .select('id')
      .where(sql<boolean>`public_id ~ ${SLUG_V3_PATTERN}`)
      .where(sql<string>`right(public_id, 5)`, '=', code)
      .executeTakeFirst()
    if (!taken) return `${prefix}-${code}`
  }
  throw new Error(`generateUniqueSlug: no free slug code after ${MAX_SLUG_CODE_ATTEMPTS} attempts`)
}

const MAX_SLUG_CODE_ATTEMPTS = 20

/**
 * Unions `relatedStops` (Wiener Linien RBLs, see ADR-0023) across every raw
 * feed entry that currently maps to the same canonical disruption —
 * because grouping (domain/grouping.ts) merges several distinct raw feed
 * entries into one canonical disruption when they describe the same
 * real-world event, and those entries can legitimately name *different*
 * specific stops that same event affects (e.g. two construction reports
 * for two ends of the same worksite).
 *
 * Deliberately computed fresh from `importDisruptionsBatch`'s *current*
 * batch of entries every run, never merged with whatever was previously
 * persisted: a disruption's relatedStops must be able
 * to shrink, not just grow, when the live feed genuinely narrows or drops
 * a stop — a history-preserving merge would let a stop that's no longer
 * attested by any current entry stay wrongly attached forever, recreating
 * the very over-inclusion bug this endpoint exists to fix. Returns
 * `undefined` (never an invented empty array) when none of the given
 * entries' provider_meta uses this field at all, e.g. a future non-WL
 * provider.
 */
function unionRelatedStops(providerMetas: Array<Record<string, unknown>>): number[] | undefined {
  let sawKey = false
  const union = new Set<number>()
  for (const meta of providerMetas) {
    if (Array.isArray(meta.relatedStops)) {
      sawKey = true
      for (const value of meta.relatedStops) {
        if (typeof value === 'number') {
          union.add(value)
        }
      }
    }
  }
  return sawKey ? [...union] : undefined
}

/**
 * Aggregates every entry that currently maps to the same canonical
 * disruption — union of relatedLineNames (resolved to line ids) and of
 * relatedStops (see unionRelatedStops) — for `importDisruptionsBatch` to
 * pass identically into every one of that disruption's per-entry
 * `upsertDisruptionContent`/`replaceImpacts` calls in a run. Without this,
 * grouping's guarantee is only "same title/category/priority/owner", never
 * "same lines" (the grouping key excludes line names entirely — see
 * content-hash.ts), so two same-key entries reporting different lines can
 * land in one group; persisting only one entry's own lines at a time (the
 * pre-fix behavior) meant `disruption_impacts` — and therefore this
 * endpoint's line-id prefilter — silently lost whichever line wasn't the
 * last one written.
 */
function aggregateGroupEntries(
  entries: ImportEntry[],
  lineIdByName: Map<string, number>,
): {
  lineIds: number[]
  relatedStops: number[] | undefined
  times: { startTime: Date | null; endTime: Date | null; resumeTime: Date | null }
} {
  const lineNames = [...new Set(entries.flatMap((e) => e.normalized.relatedLineNames))]
  return {
    lineIds: toLineIds(lineNames, lineIdByName),
    relatedStops: unionRelatedStops(entries.map((e) => e.normalized.providerMeta)),
    times: aggregateGroupTimes(entries),
  }
}

/** Applies aggregateGroupEntries's relatedStops union onto one entry's own normalized data, leaving title/description/etc. — and therefore this entry's own individual content-hash/versioning outcome — untouched. */
function withAggregatedRelatedStops(
  normalized: NormalizedEntry,
  relatedStops: number[] | undefined,
): NormalizedEntry {
  if (relatedStops === undefined) {
    return normalized
  }
  return { ...normalized, providerMeta: { ...normalized.providerMeta, relatedStops } }
}

/**
 * Aggregates startTime/endTime/resumeTime across a group's members the same
 * way unionRelatedStops aggregates relatedStops: one grouped Wiener-Linien
 * event's raw feed entries can each carry their own, slightly different
 * time block (see aggregateGroupEntries's doc above) even though the
 * grouping key already established they describe one real-world event.
 * Left unreconciled, every one of those entries flows through its own
 * upsertDisruptionContent call with its own unaggregated times — since
 * these three fields are part of contentHash (content-hash.ts), the hash
 * flips member-to-member on every single import tick, inserting a spurious
 * new disruption_versions row each time even though nothing meaningfully
 * changed (the version-churn half of a reported "duplicate
 * messages"/"weird history" bug — see ADR-0024 for the separate,
 * still-open external-id-reuse half of that report).
 *
 * startTime takes the earliest known start; endTime/resumeTime take the
 * latest known value (null only when every member's is null) — the
 * broadest window any member has reported for what is fundamentally one
 * event. resumeTime's max-over-min choice is a judgment call (a
 * prediction, not a fact every member reports identically) worth
 * revisiting if it turns out to misrepresent genuinely divergent resume
 * estimates.
 */
export function aggregateGroupTimes(entries: ImportEntry[]): {
  startTime: Date | null
  endTime: Date | null
  resumeTime: Date | null
} {
  let startTime: Date | null = null
  let endTime: Date | null = null
  let resumeTime: Date | null = null
  for (const { normalized } of entries) {
    if (normalized.startTime !== null && (startTime === null || normalized.startTime < startTime)) {
      startTime = normalized.startTime
    }
    if (normalized.endTime !== null && (endTime === null || normalized.endTime > endTime)) {
      endTime = normalized.endTime
    }
    if (
      normalized.resumeTime !== null &&
      (resumeTime === null || normalized.resumeTime > resumeTime)
    ) {
      resumeTime = normalized.resumeTime
    }
  }
  return { startTime, endTime, resumeTime }
}

/**
 * Applies aggregateGroupTimes's time window onto one entry's own normalized
 * data and recomputes contentHash and kind to match — unlike
 * withAggregatedRelatedStops, this must keep both in lockstep with the
 * aggregated times, not just contentHash: startTime/endTime/resumeTime are
 * hashed fields (see aggregateGroupTimes's doc for why leaving them out of
 * sync is exactly the bug this exists to fix), and classifyDisruptionKind
 * (kind-classifier.ts) also branches on resumeTimeSeconds for category 2
 * ("Störung Lang" — null resume time means CONSTRUCTION, a real one falls
 * through to DISRUPTION/title-pattern). A member whose own resumeTime was
 * null before aggregation but becomes non-null after it (or vice versa)
 * would otherwise keep normalizeEntry's stale, pre-aggregation kind
 * forever: once every member's contentHash converges, upsertDisruptionContent
 * never revisits kind again on later ticks.
 */
export function withAggregatedTimes(
  normalized: NormalizedEntry,
  times: { startTime: Date | null; endTime: Date | null; resumeTime: Date | null },
): NormalizedEntry {
  const merged = { ...normalized, ...times }
  const resumeTimeSeconds = merged.resumeTime
    ? Math.floor(merged.resumeTime.getTime() / 1000)
    : null
  return {
    ...merged,
    kind: classifyDisruptionKind(merged.categoryId, merged.title, resumeTimeSeconds),
    contentHash: computeContentHash({
      categoryId: merged.categoryId,
      title: merged.title,
      description: merged.description,
      descriptionHtml: merged.descriptionHtml,
      status: 'active',
      startTime: merged.startTime ? merged.startTime.toISOString() : null,
      endTime: merged.endTime ? merged.endTime.toISOString() : null,
      resumeTime: merged.resumeTime ? merged.resumeTime.toISOString() : null,
    }),
  }
}

/**
 * Inserts a brand-new Disruption (existingId===null) or updates an
 * existing one in place, versioning only when contentHash actually
 * changed (including a status flip back to 'active', since `status` is
 * itself part of contentHash — see content-hash.ts). Shared by both the
 * "known external id" update path and the "attached to an existing group"
 * path (see importDisruptionsBatch below) — attaching to a group can
 * still represent a genuine content change for the target disruption
 * (contentHash's field set is a superset of the grouping key's), so both
 * paths must run the same comparison.
 */
/**
 * ADR-0052: the feed object a version was built from, as stored in
 * disruption_versions.raw. For a grouped disruption that is the anchor
 * entry, whose title and text the version carries.
 */
function rawSourceJson(normalized: NormalizedEntry): string | null {
  return normalized.source === undefined ? null : JSON.stringify(normalized.source)
}

async function upsertDisruptionContent(
  trx: Transaction<DB>,
  existingId: number | null,
  slugContext: { lineNames: string[]; title: string; startTimeSeconds: number | null } | null,
  normalized: NormalizedEntry,
  lineIds: number[],
  importRunId: number | null,
): Promise<{ disruptionId: number; outcome: 'created' | 'changed' | 'unchanged' }> {
  // Aggregation across a group's members (relatedStops union, line ids)
  // happens entirely in the caller (importDisruptionsBatch) before this
  // function runs — see unionRelatedStops's doc for why that must be
  // computed fresh from the current batch rather than merged with
  // whatever this row already has persisted.
  const providerMetaJson = JSON.stringify(normalized.providerMeta)

  if (existingId === null) {
    if (!slugContext) {
      throw new Error(
        'upsertDisruptionContent: slugContext is required when inserting a new disruption',
      )
    }
    const publicId = await generateUniqueSlug(trx, {
      lineNames: slugContext.lineNames,
      title: slugContext.title,
      providerId: normalized.providerId,
      firstSeenAt: new Date(),
    })

    const inserted = await trx
      .insertInto('disruptions')
      .values({
        public_id: publicId,
        provider_id: normalized.providerId,
        operator_id: normalized.operatorId,
        category_id: normalized.categoryId,
        kind: normalized.kind,
        classifier_version: normalized.classifierVersion,
        is_news: normalized.isNews,
        is_stop_change: normalized.isStopChange,
        status: 'active',
        title: normalized.title,
        description: normalized.description,
        description_html: normalized.descriptionHtml,
        start_time: normalized.startTime,
        end_time: normalized.endTime,
        resume_time: normalized.resumeTime,
        content_hash: normalized.contentHash,
        grouping_key: normalized.groupingKey,
        provider_meta: providerMetaJson,
      })
      .returning('id')
      .executeTakeFirstOrThrow()

    await trx
      .insertInto('disruption_versions')
      .values({
        disruption_id: inserted.id,
        version_no: 1,
        content_hash: normalized.contentHash,
        title: normalized.title,
        description: normalized.description,
        description_html: normalized.descriptionHtml,
        status: 'active',
        start_time: normalized.startTime,
        end_time: normalized.endTime,
        resume_time: normalized.resumeTime,
        import_run_id: importRunId,
        raw: rawSourceJson(normalized),
      })
      .execute()

    await replaceImpacts(trx, inserted.id, lineIds, normalized.kindMeta)

    return { disruptionId: inserted.id, outcome: 'created' }
  }

  const current = await trx
    .selectFrom('disruptions')
    .select(['content_hash'])
    .where('id', '=', existingId)
    .executeTakeFirstOrThrow()

  if (current.content_hash === normalized.contentHash) {
    // contentHash covers title/description/status/times only (see
    // content-hash.ts) — deliberately NOT line associations or
    // provider_meta. Legacy syncs traffic_info_line independently of the
    // description-change check (its array_diff-based diff-and-replace runs
    // unconditionally on every import_disruptions.php entry), so an unchanged description must still
    // resync impacts here; otherwise a line added/removed from an
    // otherwise-identical disruption would silently go unrecorded.
    //
    // provider_meta needs the same resync, for the same reason: it can
    // carry data (e.g. Wiener Linien's relatedStops RBLs, see ADR-0023)
    // that changes on the live feed independently of title/description —
    // a row whose provider_meta was written before relatedStops existed,
    // or by the legacy migration (which never populated it), would
    // otherwise keep an absent/stale relatedStops forever unless its
    // visible content also happens to change, permanently misclassifying
    // it as line-wide in GET /v1/monitor/stations/{id}/disruptions
    // (flagged in PR review — see disruptions-read-repository.ts's
    // relatedStopRbls filter).
    //
    // description_html needs the same resync, for a related reason:
    // computeContentHash normalizes <img src> before hashing (content-
    // hash.ts) so a routine re-mirror (same image, fresh generated
    // filename) doesn't manufacture a spurious version — but that means
    // THIS branch is exactly where a re-mirrored image's new filename
    // would otherwise never reach the stored row. Without writing it here,
    // the response keeps serving the old (now up for deletion) filename
    // forever, while the freshly downloaded media row is orphaned and
    // pruned on the very next run (pruneOrphanedMedia matches by filename
    // presence in description_html).
    //
    // grouping_key needs the same resync (ADR-0037): the key format moved
    // to v2 without any visible content change, so an active group whose
    // text stays the same would otherwise keep its legacy key forever —
    // new entries (planGrouping) and consolidation compare against this
    // column and could never match it again. Not a content change: no
    // version, last_changed_at untouched.
    await trx
      .updateTable('disruptions')
      .set({
        provider_meta: providerMetaJson,
        description_html: normalized.descriptionHtml,
        grouping_key: normalized.groupingKey,
      })
      .where('id', '=', existingId)
      .execute()
    await replaceImpacts(trx, existingId, lineIds, normalized.kindMeta)
    return { disruptionId: existingId, outcome: 'unchanged' }
  }

  await trx
    .updateTable('disruptions')
    .set({
      category_id: normalized.categoryId,
      kind: normalized.kind,
      classifier_version: normalized.classifierVersion,
      is_news: normalized.isNews,
      is_stop_change: normalized.isStopChange,
      status: 'active',
      title: normalized.title,
      description: normalized.description,
      description_html: normalized.descriptionHtml,
      start_time: normalized.startTime,
      end_time: normalized.endTime,
      resume_time: normalized.resumeTime,
      last_changed_at: new Date(),
      deleted_at: null,
      content_hash: normalized.contentHash,
      grouping_key: normalized.groupingKey,
      provider_meta: providerMetaJson,
    })
    .where('id', '=', existingId)
    .execute()

  const maxVersion = await trx
    .selectFrom('disruption_versions')
    .select(({ fn }) => fn.max('version_no').as('max'))
    .where('disruption_id', '=', existingId)
    .executeTakeFirst()
  const nextVersion = (maxVersion?.max ?? 0) + 1

  await trx
    .insertInto('disruption_versions')
    .values({
      disruption_id: existingId,
      version_no: nextVersion,
      content_hash: normalized.contentHash,
      title: normalized.title,
      description: normalized.description,
      description_html: normalized.descriptionHtml,
      status: 'active',
      start_time: normalized.startTime,
      end_time: normalized.endTime,
      resume_time: normalized.resumeTime,
      import_run_id: importRunId,
      raw: rawSourceJson(normalized),
    })
    .execute()

  await replaceImpacts(trx, existingId, lineIds, normalized.kindMeta)

  return { disruptionId: existingId, outcome: 'changed' }
}

/**
 * Maps one feed entry's external_id onto `entityId` and records the positive
 * sighting. `observedAt` is the batch's single fixed import instant
 * (importDisruptionsBatch's importObservedAt) — every member seen in one tick
 * gets the same `last_seen_at`, not a timestamp drifting across the batch.
 * Returns the reference's id so the caller can attach its member state.
 */
async function upsertExternalReference(
  trx: Transaction<DB>,
  entityId: number,
  providerId: string,
  externalId: string,
  groupingKey: string | null,
  observedAt: Date,
): Promise<number> {
  const row = await trx
    .insertInto('external_references')
    .values({
      entity_type: 'disruption',
      entity_id: entityId,
      provider_id: providerId,
      external_id: externalId,
      first_seen_at: observedAt,
      last_seen_at: observedAt,
      grouping_key: groupingKey,
    })
    .onConflict((oc) =>
      oc
        .columns(['entity_type', 'provider_id', 'external_id'])
        .where('retired_at', 'is', null)
        .doUpdateSet({
          entity_id: entityId,
          last_seen_at: observedAt,
          ...(groupingKey !== null ? { grouping_key: groupingKey } : {}),
        }),
    )
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

/**
 * ADR-0035: stores one seen member's own, UNAGGREGATED times — must be fed
 * the feed entry's own `normalized` values, never the withAggregatedTimes()
 * result, or "23:00 + unknown" would be persisted as "23:00" again. A sighting
 * is positive information and is taken over on every tick, also on one the
 * deletion guard blocks: present, not missing (member-lifecycle.ts
 * #planMemberPresence).
 */
async function upsertMemberState(
  trx: Transaction<DB>,
  externalReferenceId: number,
  member: {
    startTime: Date | null
    endTime: Date | null
    resumeTime: Date | null
    title: string
    description: string
    relatedLineNames: string[]
  },
  importRunId: number | null,
): Promise<void> {
  const values = {
    start_time: member.startTime,
    end_time: member.endTime,
    resume_time: member.resumeTime,
    // ADR-0037: this member's own content — the next tick's event-identity
    // check compares a reused slot against it, never against the group's
    // "last writer wins" title.
    title: member.title,
    description: member.description,
    line_names: member.relatedLineNames,
    is_present: true,
    missing_since_at: null,
    last_seen_import_run_id: importRunId,
    updated_at: new Date(),
  }
  await trx
    .insertInto('disruption_member_state')
    .values({ external_reference_id: externalReferenceId, ...values })
    .onConflict((oc) => oc.column('external_reference_id').doUpdateSet(values))
    .execute()
}

/** One positive feed sighting of `entry` as a member of `entityId`: reference + its raw member state. */
async function recordMemberSighting(
  trx: Transaction<DB>,
  entityId: number,
  entry: ImportEntry,
  observedAt: Date,
  importRunId: number | null,
): Promise<void> {
  const referenceId = await upsertExternalReference(
    trx,
    entityId,
    entry.normalized.providerId,
    entry.normalized.externalId,
    entry.normalized.groupingKey,
    observedAt,
  )
  await upsertMemberState(trx, referenceId, entry.normalized, importRunId)
}

interface DisruptionContinuitySnapshot {
  status: 'active' | 'deleted'
  groupingKey: string
  title: string
  description: string
  kind: string
  isNews: boolean
  deletedAt: Date | null
}

interface PreviousMember {
  groupingKey: string | null
  presence: MemberPresenceState | undefined
  content: EventContent | null
  /** Own persisted times and departure — word-identical-resumption.ts. */
  endTime: Date | null
  resumeTime: Date | null
  missingSinceAt: Date | null
}

/** Pre-tick presence from a member_state row; `undefined` without any row (pre-ADR-0035). */
function toPresenceState(
  stateId: number | null,
  isPresent: boolean | null,
  missingSinceAt: Date | null,
): MemberPresenceState | undefined {
  if (stateId === null) return undefined
  if (isPresent === false) return 'absent'
  return missingSinceAt === null ? 'present' : 'pending'
}

/**
 * This member's own last content (ADR-0037). Legacy fallback for references
 * whose member state predates the content columns: the Disruption's text
 * only when this member's own persisted grouping key equals the Disruption's
 * — the key hashes title and description, so equality proves the member
 * last carried exactly that text. Anything else is `null` (no evidence).
 * No line names in the fallback: the Disruption's impacts are the union over
 * all members.
 */
function previousMemberContent(
  previous: PreviousMember | undefined,
  snapshot: DisruptionContinuitySnapshot,
): EventContent | null {
  if (previous === undefined) return null
  if (previous.content !== null) return previous.content
  if (previous.groupingKey !== null && previous.groupingKey === snapshot.groupingKey) {
    return { title: snapshot.title, description: snapshot.description, lineNames: [] }
  }
  return null
}

interface CurrentMember {
  externalId: string
  referenceId: number
  /** `null` when this reference has no persisted member state yet (pre-ADR-0035). */
  state: MemberState | null
}

/**
 * Current (non-retired) members of the given disruptions with their member
 * state, keyed by String(disruptionId) — the bigint-as-string hazard
 * documented in importDisruptionsBatch applies. Passed as one array
 * parameter rather than an `IN ($1, ...)` list: a whole provider scope can
 * exceed PostgreSQL's bind-parameter limit (see findDivergedGroups).
 *
 * `retired_at IS NULL` is right here and only here: this feeds the import's
 * own active guard/continuity decisions. The public read path deliberately
 * keeps retired references of an old event (lifecycle-sql.ts).
 */
async function loadCurrentMembers(
  trx: Transaction<DB>,
  disruptionIds: ReadonlyArray<number>,
): Promise<Map<string, CurrentMember[]>> {
  const map = new Map<string, CurrentMember[]>()
  if (disruptionIds.length === 0) {
    return map
  }
  const rows = await trx
    .selectFrom('external_references as ref')
    .leftJoin('disruption_member_state as ms', 'ms.external_reference_id', 'ref.id')
    .select([
      'ref.id as reference_id',
      'ref.entity_id as entity_id',
      'ref.external_id as external_id',
      'ms.external_reference_id as state_id',
      'ms.start_time as start_time',
      'ms.end_time as end_time',
      'ms.resume_time as resume_time',
      'ms.is_present as is_present',
      'ms.missing_since_at as missing_since_at',
    ])
    .where('ref.entity_type', '=', 'disruption')
    .where('ref.retired_at', 'is', null)
    .where(sql<boolean>`ref.entity_id = any(${disruptionIds.map(String)}::bigint[])`)
    .orderBy('ref.id')
    .execute()
  for (const row of rows) {
    const key = String(row.entity_id)
    const list = map.get(key) ?? []
    list.push({
      externalId: row.external_id,
      referenceId: row.reference_id,
      state:
        row.state_id === null
          ? null
          : {
              startTime: row.start_time,
              endTime: row.end_time,
              resumeTime: row.resume_time,
              isPresent: row.is_present ?? true,
              missingSinceAt: row.missing_since_at,
            },
    })
    map.set(key, list)
  }
  return map
}

/**
 * Writes an unseen member's next presence (member-lifecycle.ts
 * #planMemberPresence) — only ever called after the deletion guard accepted
 * the snapshot. A member without any state row gets one with unknown times.
 */
async function writeMemberPresence(
  trx: Transaction<DB>,
  externalReferenceId: number,
  presence: MemberPresence,
): Promise<void> {
  const values = {
    is_present: presence.isPresent,
    missing_since_at: presence.missingSinceAt,
    updated_at: new Date(),
  }
  await trx
    .insertInto('disruption_member_state')
    .values({ external_reference_id: externalReferenceId, ...values })
    .onConflict((oc) => oc.column('external_reference_id').doUpdateSet(values))
    .execute()
}

/**
 * ADR-0024: marks an ExternalReference as historical once the continuity
 * check (domain/external-id-continuity.ts) decides a reused external_id no
 * longer describes the same event — the row and its history stay exactly
 * as they were, only `retired_at` changes. Must run before
 * insertSplitDisruption's own upsertExternalReference call for the same
 * external_id: once retired, the row falls outside the partial unique index
 * (migration 20260919120000), so the new mapping can be inserted as a fresh
 * row instead of colliding with it.
 *
 * Scoped by `entityId`, not just provider+external_id: an external_id's
 * *currently active* mapping may by now belong to a disruption other than
 * the one the caller means to retire it from (it moved on via a later,
 * independent import tick). Without this scope, retiring here would repoint
 * — really, blank out — that unrelated disruption's live mapping instead of
 * doing nothing, breaking both callers' idempotency.
 */
async function retireExternalReference(
  trx: Transaction<DB>,
  providerId: string,
  externalId: string,
  entityId: number,
  retiredAt: Date,
): Promise<void> {
  await trx
    .updateTable('external_references')
    .set({ retired_at: retiredAt })
    .where('entity_type', '=', 'disruption')
    .where('provider_id', '=', providerId)
    .where('external_id', '=', externalId)
    .where('entity_id', '=', entityId)
    .where('retired_at', 'is', null)
    .execute()
}

/**
 * ADR-0037 split-off (Schritt 2 of the historical repair): moves the versions
 * after `keepThroughVersion` into a new Disruption instead of deleting them,
 * so the later event keeps its own history under its own slug.
 *
 * Versions are MOVED (their ids kept), never copied: translation eligibility
 * (translation_watermarks.first_eligible_version_id) and the per-version
 * translation refs of the read path compare version ids — copies would get
 * fresh ids and make historical texts translation-eligible. Text origins and
 * `updates[]` are windows over (disruption_id, version_no) and are simply
 * recomputed per Disruption. See ADR-0037 for the full reference inventory.
 *
 * Member timelines are cut at the first moved version (`cutAt`), never
 * copied across:
 *  - the old reference keeps first_seen_at, gets retired_at = cutAt and a
 *    last_seen_at reconstructed as the last successful import run of the
 *    same source before the cut (or, if pruned, the kept version's
 *    valid_from — reported as approximated); its member state is rebuilt
 *    from the kept version and marked absent since the cut;
 *  - the new reference starts at first_seen_at = cutAt and takes over the
 *    reference's actual last_seen_at, grouping key and member state — those
 *    were already written by the later event.
 *
 * Returns `null` when there is nothing to move (a repeat run): only the
 * deleted snapshot this repair itself writes may sit after the kept version.
 */
async function splitOffForeignVersions(
  trx: Transaction<DB>,
  input: {
    disruption: Selectable<DisruptionsTable>
    keptVersion: Selectable<DisruptionVersionsTable>
    keepThroughVersion: number
    handOverExternalIds: string[]
    providerId: string
    newCategoryId: number
    keptGroupingKey: string
    keptLineNames: string[] | null
  },
): Promise<SplitOffResult | null> {
  const { disruption, keptVersion } = input
  const toMove = await trx
    .selectFrom('disruption_versions')
    .selectAll()
    .where('disruption_id', '=', disruption.id)
    .where('version_no', '>', input.keepThroughVersion)
    .orderBy('version_no')
    .execute()
  const onlyOwnDeletedSnapshot =
    toMove.length === 1 &&
    toMove[0]!.version_no === input.keepThroughVersion + 1 &&
    toMove[0]!.status === 'deleted' &&
    toMove[0]!.title === keptVersion.title &&
    toMove[0]!.description_html === keptVersion.description_html
  const first = toMove[0]
  const last = toMove.at(-1)
  if (first === undefined || last === undefined || onlyOwnDeletedSnapshot) return null
  const cutAt = new Date(first.valid_from)

  // --- the new Disruption, from the later event's own latest version ------
  const lineRows = await trx
    .selectFrom('disruption_impacts')
    .leftJoin('lines', 'lines.id', 'disruption_impacts.line_id')
    .select(['lines.name as name'])
    .where('disruption_impacts.disruption_id', '=', disruption.id)
    .orderBy('disruption_impacts.sort_order')
    .execute()
  const lineNames = [
    ...new Set(lineRows.map((row) => row.name).filter((n): n is string => n !== null)),
  ]
  const normalized = normalizeEntry(
    {
      externalId: input.handOverExternalIds[0] ?? disruption.public_id,
      title: last.title,
      descriptionHtml: last.description_html,
      categoryId: input.newCategoryId,
      startTimeSeconds: last.start_time
        ? Math.floor(new Date(last.start_time).getTime() / 1000)
        : null,
      endTimeSeconds: last.end_time ? Math.floor(new Date(last.end_time).getTime() / 1000) : null,
      resumeTimeSeconds: last.resume_time
        ? Math.floor(new Date(last.resume_time).getTime() / 1000)
        : null,
      relatedLineNames: lineNames,
      elevatorAttributes: null,
      providerMeta: (disruption.provider_meta ?? {}) as Record<string, unknown>,
    },
    { providerId: input.providerId, operatorId: disruption.operator_id, mediaUrlPrefix: null },
  )
  const newPublicId = await generateUniqueSlug(trx, {
    lineNames,
    title: first.title,
    providerId: input.providerId,
    // The split-off disruption is first seen at the cut (its first_seen_at below).
    firstSeenAt: new Date(first.valid_from),
  })
  const lastValidFrom = new Date(last.valid_from)
  const inserted = await trx
    .insertInto('disruptions')
    .values({
      public_id: newPublicId,
      provider_id: disruption.provider_id,
      operator_id: disruption.operator_id,
      category_id: input.newCategoryId,
      kind: normalized.kind,
      classifier_version: normalized.classifierVersion,
      is_news: normalized.isNews,
      is_stop_change: normalized.isStopChange,
      status: last.status,
      title: last.title,
      description: last.description,
      description_html: last.description_html,
      start_time: last.start_time,
      end_time: last.end_time,
      resume_time: last.resume_time,
      first_seen_at: cutAt,
      last_changed_at: lastValidFrom,
      deleted_at: last.status === 'deleted' ? (disruption.deleted_at ?? lastValidFrom) : null,
      // The version's own hash, so the next import tick compares like with like.
      content_hash: last.content_hash,
      grouping_key: normalized.groupingKey,
      provider_meta: JSON.stringify(disruption.provider_meta ?? {}),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  const newDisruptionId = Number(inserted.id)

  // --- move (not copy) the versions, renumbered from 1 -------------------
  await trx
    .updateTable('disruption_versions')
    .set((eb) => ({
      disruption_id: newDisruptionId,
      version_no: eb('version_no', '-', input.keepThroughVersion),
    }))
    .where('disruption_id', '=', disruption.id)
    .where('version_no', '>', input.keepThroughVersion)
    .execute()

  // --- impacts and media belong to the later event too -------------------
  await sql`
    INSERT INTO disruption_impacts (disruption_id, line_id, precision, sort_order, kind_meta)
    SELECT ${newDisruptionId}, line_id, precision, sort_order, kind_meta
    FROM disruption_impacts
    WHERE disruption_id = ${disruption.id}
  `.execute(trx)
  const movedHtml = toMove.map((v) => v.description_html).join('\n')
  const media = await trx
    .selectFrom('disruption_media')
    .select(['filename', 'source_url', 'bytes', 'content_type'])
    .where('disruption_id', '=', disruption.id)
    .execute()
  const copiedMediaFilenames: string[] = []
  for (const row of media) {
    if (!movedHtml.includes(row.filename)) continue
    await trx
      .insertInto('disruption_media')
      .values({ disruption_id: newDisruptionId, ...row })
      .onConflict((oc) => oc.columns(['disruption_id', 'filename']).doNothing())
      .execute()
    copiedMediaFilenames.push(row.filename)
  }

  // --- hand the references over, timelines cut at cutAt ------------------
  const runBeforeCut =
    first.import_run_id === null
      ? undefined
      : await trx
          .selectFrom('import_runs as previous')
          .innerJoin('import_runs as foreign', 'foreign.source', 'previous.source')
          .select(['previous.id as id', 'previous.started_at as started_at'])
          .where('foreign.id', '=', first.import_run_id)
          .where('previous.status', '=', 'success')
          .where('previous.started_at', '<', cutAt)
          .orderBy('previous.started_at', 'desc')
          .limit(1)
          .executeTakeFirst()

  const timelines: SplitOffResult['timelines'] = []
  for (const externalId of input.handOverExternalIds) {
    const ref = await trx
      .selectFrom('external_references')
      .selectAll()
      .where('entity_type', '=', 'disruption')
      .where('provider_id', '=', input.providerId)
      .where('external_id', '=', externalId)
      .where('entity_id', '=', disruption.id)
      .where('retired_at', 'is', null)
      .executeTakeFirst()
    if (!ref) continue // already handed over or retired earlier — nothing to move
    const state = await trx
      .selectFrom('disruption_member_state')
      .selectAll()
      .where('external_reference_id', '=', ref.id)
      .executeTakeFirst()

    const firstSeenAt = new Date(ref.first_seen_at)
    const reconstructed = runBeforeCut
      ? { at: new Date(runBeforeCut.started_at), basis: 'import-run-before-cut' as const }
      : { at: new Date(keptVersion.valid_from), basis: 'approximated-kept-version' as const }
    const oldLastSeenAt = new Date(Math.max(firstSeenAt.getTime(), reconstructed.at.getTime()))

    await trx
      .updateTable('external_references')
      .set({ retired_at: cutAt, last_seen_at: oldLastSeenAt, grouping_key: input.keptGroupingKey })
      .where('id', '=', ref.id)
      .execute()
    const oldState = {
      start_time: keptVersion.start_time,
      end_time: keptVersion.end_time,
      resume_time: keptVersion.resume_time,
      is_present: false,
      missing_since_at: cutAt,
      last_seen_import_run_id: runBeforeCut ? Number(runBeforeCut.id) : null,
      title: keptVersion.title,
      description: keptVersion.description,
      line_names: input.keptLineNames,
    }
    await trx
      .insertInto('disruption_member_state')
      .values({ external_reference_id: ref.id, ...oldState })
      .onConflict((oc) => oc.column('external_reference_id').doUpdateSet(oldState))
      .execute()

    const newRef = await trx
      .insertInto('external_references')
      .values({
        entity_type: 'disruption',
        entity_id: newDisruptionId,
        provider_id: input.providerId,
        external_id: externalId,
        first_seen_at: cutAt,
        last_seen_at: ref.last_seen_at,
        grouping_key: ref.grouping_key,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    if (state) {
      await trx
        .insertInto('disruption_member_state')
        .values({
          external_reference_id: newRef.id,
          start_time: state.start_time,
          end_time: state.end_time,
          resume_time: state.resume_time,
          is_present: state.is_present,
          missing_since_at: state.missing_since_at,
          last_seen_import_run_id: state.last_seen_import_run_id,
          title: state.title,
          description: state.description,
          line_names: state.line_names,
        })
        .execute()
    }

    timelines.push({
      externalId,
      old: {
        firstSeenAt,
        lastSeenAt: oldLastSeenAt,
        retiredAt: cutAt,
        lastSeenBasis: reconstructed.basis,
      },
      new: {
        firstSeenAt: cutAt,
        lastSeenAt: new Date(ref.last_seen_at),
        retiredAt: null,
        lastSeenBasis: 'copied',
      },
    })
  }

  const remaining = await trx
    .selectFrom('external_references')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('entity_type', '=', 'disruption')
    .where('entity_id', '=', disruption.id)
    .where('retired_at', 'is', null)
    .executeTakeFirst()

  return {
    newDisruptionId,
    newPublicId,
    movedVersionNos: toMove.map((v) => v.version_no),
    cutAt,
    copiedMediaFilenames,
    timelines,
    remainingActiveMembers: Number(remaining?.count ?? 0),
  }
}

export interface RewindContaminatedDisruptionParams {
  publicId: string
  /** The last version considered legitimate — everything after it is deleted. */
  keepThroughVersion: number
  /**
   * External ids currently (still, wrongly) mapped to this disruption that
   * actually belong to a later, contaminating event and must stop pointing
   * here. Retired, never deleted — see retireExternalReference's own doc.
   */
  retireExternalIds: string[]
  /**
   * The retained version's real category — required, not inferred:
   * `disruptions.category_id` is a "last writer wins" column (see
   * content-hash.ts's module doc) and by the time a disruption is
   * contaminated it most likely reflects the *later*, bogus event, not the
   * version being restored. Same reasoning as split-diverged-disruptions.ts's
   * `--force-split --category-id`.
   */
  categoryId: number
  /**
   * `disruption_versions` has no per-version line snapshot (see migration
   * 20260816130000) — if omitted (`undefined`), `disruption_impacts` is left
   * untouched (it may still reflect the later, contaminated content). An
   * explicit empty array is different from omission: it resyncs
   * `disruption_impacts` to no lines at all, for a retained version that
   * legitimately affects none.
   */
  relatedLineNames?: string[]
  providerId?: string
  retiredAt?: Date
  /**
   * ADR-0037: move the versions after keepThroughVersion into a new
   * Disruption (own slug, own history) instead of deleting them, and hand
   * `retireExternalIds` over to it with their timelines cut at the first
   * foreign version (see splitOffForeignVersions).
   */
  splitOff?: boolean
  /** Category of the split-off Disruption; defaults to the current `category_id`, which belongs to the later event. */
  newCategoryId?: number
}

export interface MemberTimelineSide {
  firstSeenAt: Date
  lastSeenAt: Date
  retiredAt: Date | null
  /** Where lastSeenAt came from — the old side is reconstructed at the cut, never copied. */
  lastSeenBasis: 'copied' | 'import-run-before-cut' | 'approximated-kept-version'
}

export interface SplitOffResult {
  newDisruptionId: number
  newPublicId: string
  movedVersionNos: number[]
  /** valid_from of the first moved version — where the member timelines are cut. */
  cutAt: Date
  copiedMediaFilenames: string[]
  timelines: Array<{ externalId: string; old: MemberTimelineSide; new: MemberTimelineSide }>
  /** Active members the old Disruption still has after the hand-over. */
  remainingActiveMembers: number
}

export interface RewindContaminatedDisruptionResult {
  disruptionId: number
  publicId: string
  retiredExternalIds: string[]
  deletedVersionNos: number[]
  keptVersionNo: number
  contentChanged: boolean
  /** `null` without splitOff, or when there was nothing left to move (repeat run). */
  splitOff: SplitOffResult | null
}

/**
 * One-off repair (ADR-0024 follow-up) for a Disruption that already
 * accumulated multiple unrelated real-world events under one external_id
 * before the continuity check existed — `importDisruptionsBatch`'s ADR-0024
 * wiring only ever prevents this going forward, it never rewrites history
 * that was already merged in. Backs `pnpm db:rewind-contaminated-disruption`.
 *
 * Deliberately does not attempt to auto-detect the correct
 * keepThroughVersion/retireExternalIds/categoryId — `disruption_versions`
 * has no stored category_id (see migration 20260816130000), so no
 * automatic classifier here could be confident; this requires the same
 * human, feed-verified review as split-diverged-disruptions.ts's
 * `--force-split` already does, for the same reason ("keine erfundenen
 * Schnittstellen").
 *
 * Restores lifecycle status too, not just content: restoredStatus/
 * restoredDeletedAt/restoredLastChangedAt below are derived from both the
 * row's current (possibly contamination-tainted) status and the kept
 * version's own status. An earlier version of this function left
 * status/deleted_at untouched entirely, reasoning that once every
 * external_id was retired the very next import tick would terminate it
 * anyway — that reasoning silently assumed retireExternalIds always covers
 * *all* of a disruption's live external_ids, which is not guaranteed (a
 * disruption can keep other, unrelated live members), and it never handled
 * the kept version itself having been the one that was `deleted` (a
 * genuinely-concluded event later contaminated by an unrelated active one).
 *
 * Idempotent by construction: retireExternalReference's own `retired_at IS
 * NULL` guard makes a second retirement a no-op, the version DELETE removes
 * 0 rows once nothing remains above keepThroughVersion, and the disruptions
 * resync always writes the same, deterministically-derived values from
 * `disruption`/`keptVersion` on a repeat call. The deleted-snapshot insert
 * below (when the kept version is active but the restored status is
 * 'deleted') is itself skipped whenever an identical snapshot already sits
 * at keepThroughVersion + 1, so a repeat call neither deletes nor
 * reinserts it either.
 */
export async function rewindContaminatedDisruption(
  trx: Transaction<DB>,
  params: RewindContaminatedDisruptionParams,
): Promise<RewindContaminatedDisruptionResult> {
  const providerId = params.providerId ?? 'wiener-linien'
  const retiredAt = params.retiredAt ?? new Date()

  const disruption = await trx
    .selectFrom('disruptions')
    .selectAll()
    .where('public_id', '=', params.publicId)
    .executeTakeFirst()
  if (!disruption) {
    throw new Error(
      `rewindContaminatedDisruption: no disruption found with public_id "${params.publicId}"`,
    )
  }

  // A found row at exactly this version_no is by construction never past
  // the disruption's actual latest version, so this lookup alone already
  // covers "does this version exist" — a separate ">max" check would be
  // unreachable dead code.
  const keptVersion = await trx
    .selectFrom('disruption_versions')
    .selectAll()
    .where('disruption_id', '=', disruption.id)
    .where('version_no', '=', params.keepThroughVersion)
    .executeTakeFirst()
  if (!keptVersion) {
    throw new Error(
      `rewindContaminatedDisruption: no version ${params.keepThroughVersion} found for disruption "${params.publicId}"`,
    )
  }

  // Scoped by entity_id, deliberately NOT by retired_at: this row is the
  // permanent historical proof that this external_id once belonged to this
  // disruption, even if a later, independent import tick has since retired
  // it and moved it on to some other disruption entirely — retiring it again
  // below is then a harmless no-op (see idempotency note above).
  for (const externalId of params.retireExternalIds) {
    const membership = await trx
      .selectFrom('external_references')
      .select('id')
      .where('entity_type', '=', 'disruption')
      .where('provider_id', '=', providerId)
      .where('external_id', '=', externalId)
      .where('entity_id', '=', disruption.id)
      .executeTakeFirst()
    if (!membership) {
      throw new Error(
        `rewindContaminatedDisruption: external id "${externalId}" is not (and was never) a member of disruption "${params.publicId}"`,
      )
    }
  }

  const splitOff = params.splitOff
    ? await splitOffForeignVersions(trx, {
        disruption,
        keptVersion,
        keepThroughVersion: params.keepThroughVersion,
        handOverExternalIds: params.retireExternalIds,
        providerId,
        newCategoryId: params.newCategoryId ?? disruption.category_id,
        keptGroupingKey: computeGroupingKey({
          categoryId: params.categoryId,
          priority: null,
          owner: null,
          title: keptVersion.title,
          description: keptVersion.description,
          deleted: false,
        }),
        keptLineNames: params.relatedLineNames ?? null,
      })
    : null

  // After a split-off the handed-over references are already retired at the
  // cut; this is then a no-op for them.
  for (const externalId of params.retireExternalIds) {
    await retireExternalReference(trx, providerId, externalId, disruption.id, retiredAt)
  }

  const raw: RawDisruptionFeedEntry = {
    externalId: params.retireExternalIds[0] ?? params.publicId,
    title: keptVersion.title,
    descriptionHtml: keptVersion.description_html,
    categoryId: params.categoryId,
    startTimeSeconds: keptVersion.start_time
      ? Math.floor(keptVersion.start_time.getTime() / 1000)
      : null,
    endTimeSeconds: keptVersion.end_time ? Math.floor(keptVersion.end_time.getTime() / 1000) : null,
    resumeTimeSeconds: keptVersion.resume_time
      ? Math.floor(keptVersion.resume_time.getTime() / 1000)
      : null,
    relatedLineNames: params.relatedLineNames ?? [],
    elevatorAttributes: null,
    providerMeta: {},
  }
  const normalized = normalizeEntry(raw, {
    providerId,
    operatorId: disruption.operator_id,
    mediaUrlPrefix: null,
  })
  // normalizeEntry models a live feed entry and therefore always hashes it
  // as active — restoredStatus below is the kept version's own lifecycle
  // state (DisruptionVersionsTable.status), not normalizeEntry's assumption.
  // Whichever side says 'deleted' wins: a disruption already correctly
  // concluded by the regular importer for an unrelated reason must stay
  // concluded (this function has no way to tell that apart from "current
  // status only looks deleted because of the contaminating version"), and a
  // kept version that was itself the disruption's genuine deletion must be
  // restored as such even if later contaminating versions made the row look
  // active again. There is deliberately no path back from 'deleted' to
  // 'active' here — see the CLI's own docs for the operator-facing tradeoff.
  //
  // ADR-0037 split-off: once the later event and its members moved to their
  // own Disruption, the kept event ended at the cut unless it still has
  // members of its own. Its deleted_at is then the cut, not whatever the
  // later event's lifecycle did to this row afterwards.
  const concludedByCut =
    splitOff !== null && splitOff.remainingActiveMembers === 0 ? splitOff.cutAt : null
  const restoredStatus: DisruptionStatus =
    disruption.status === 'deleted' || keptVersion.status === 'deleted' || concludedByCut !== null
      ? 'deleted'
      : 'active'
  const restoredDeletedAt =
    keptVersion.status === 'deleted'
      ? keptVersion.valid_from
      : concludedByCut !== null
        ? concludedByCut
        : disruption.status === 'deleted'
          ? disruption.deleted_at
          : null
  const restoredLastChangedAt =
    keptVersion.status === 'deleted'
      ? keptVersion.valid_from
      : concludedByCut !== null
        ? concludedByCut
        : disruption.status === 'deleted'
          ? disruption.last_changed_at
          : keptVersion.valid_from

  const restoredContentHash = computeContentHash({
    categoryId: normalized.categoryId,
    title: normalized.title,
    description: normalized.description,
    descriptionHtml: normalized.descriptionHtml,
    status: restoredStatus,
    startTime: normalized.startTime?.toISOString() ?? null,
    endTime: normalized.endTime?.toISOString() ?? null,
    resumeTime: normalized.resumeTime?.toISOString() ?? null,
  })
  const restoredGroupingKey = computeGroupingKey({
    categoryId: normalized.categoryId,
    priority: null,
    owner: null,
    title: normalized.title,
    description: normalized.description,
    deleted: restoredStatus === 'deleted',
  })

  // True exactly when the row's restored lifecycle is 'deleted' but the
  // kept version itself was active — i.e. a real termination (or a
  // contaminating version) happened strictly after keptVersion and is about
  // to be wiped by the DELETE below, with nothing to replace it: the
  // version history's own last entry would then say 'active' while
  // disruptions.status says 'deleted', which is exactly the kind of
  // internal inconsistency this repair exists to eliminate, not reintroduce.
  // (When keptVersion.status === 'deleted' this is false by construction —
  // the kept version already *is* the deleted snapshot, nothing to rebuild.)
  const needsDeletedVersionSnapshot =
    restoredStatus === 'deleted' && keptVersion.status !== 'deleted'

  // Only meaningful when needsDeletedVersionSnapshot: does a
  // disruption_versions row already sit at keepThroughVersion + 1 with
  // exactly the content a previous call of this same repair would have put
  // there? restoredContentHash is deterministic from disruption/keptVersion
  // alone, so an unchanged repeat call recomputes the identical hash — if
  // it's already there, this call is a true no-op rather than a delete-and-
  // reinsert of the same row (must be read BEFORE the DELETE below, which
  // would otherwise remove the very row being checked).
  const existingSnapshotAtNextVersion = needsDeletedVersionSnapshot
    ? await trx
        .selectFrom('disruption_versions')
        .select('content_hash')
        .where('disruption_id', '=', disruption.id)
        .where('version_no', '=', params.keepThroughVersion + 1)
        .executeTakeFirst()
    : undefined
  const alreadyInSync = existingSnapshotAtNextVersion?.content_hash === restoredContentHash

  // Versions strictly above keptVersion are always contamination and go —
  // except when we're about to reinsert an identical replacement snapshot
  // right back at keepThroughVersion + 1 (see alreadyInSync above): leave
  // that row in place instead of deleting and immediately reinserting it,
  // which would otherwise turn every repeat call into a substantive no-op
  // that still reports a non-empty deletedVersionNos — breaking this
  // function's "idempotent by construction" contract.
  const deleteFloor =
    needsDeletedVersionSnapshot && alreadyInSync
      ? params.keepThroughVersion + 1
      : params.keepThroughVersion

  const deletedVersions = await trx
    .deleteFrom('disruption_versions')
    .where('disruption_id', '=', disruption.id)
    .where('version_no', '>', deleteFloor)
    .returning('version_no')
    .execute()
  const deletedVersionNos = deletedVersions.map((v) => v.version_no).sort((a, b) => a - b)

  if (needsDeletedVersionSnapshot && !alreadyInSync) {
    if (restoredDeletedAt === null) {
      // Unreachable in practice: needsDeletedVersionSnapshot only holds when
      // disruption.status === 'deleted' (see above), and every code path
      // that sets status: 'deleted' (terminateDisruption, this function's
      // own writes) sets deleted_at alongside it in the same statement — a
      // null here means that invariant was somehow broken. Fail loudly
      // rather than silently fabricating a "now" termination timestamp.
      throw new Error(
        `rewindContaminatedDisruption: disruption "${params.publicId}" has status 'deleted' but no deleted_at; refusing to fabricate a termination timestamp`,
      )
    }
    // The kept version itself is active — any row that used to record this
    // disruption's real termination (a genuine terminateDisruption() run,
    // or a later contaminating version) was just deleted above along with
    // everything else past keptVersion. Rebuild the deleted snapshot from
    // the restored content instead of trying to keep whatever that later
    // row happened to contain — given the contamination this function
    // exists to fix, that content cannot be trusted to actually belong to
    // this disruption's real termination. Mirrors terminateDisruption's own
    // insert shape (same file), except valid_from is pinned to the real
    // historical termination moment (restoredDeletedAt — always
    // disruption.deleted_at in this branch, see above) rather than
    // defaulting to "now", and import_run_id is null since this repair
    // isn't tied to a real import run.
    await trx
      .insertInto('disruption_versions')
      .values({
        disruption_id: disruption.id,
        version_no: params.keepThroughVersion + 1,
        content_hash: restoredContentHash,
        valid_from: restoredDeletedAt,
        title: keptVersion.title,
        description: normalized.description,
        description_html: keptVersion.description_html,
        status: 'deleted',
        start_time: keptVersion.start_time,
        end_time: keptVersion.end_time,
        resume_time: keptVersion.resume_time,
        import_run_id: null,
      })
      .execute()
  }

  const contentChanged = disruption.content_hash !== restoredContentHash
  // Unconditional, not gated on contentChanged: kind/is_news/is_stop_change/
  // grouping_key are denormalized fields not fully covered by content_hash
  // (see content-hash.ts's module doc) — if the hash happens to already
  // match, they could still be wrong from the contaminating event. This is
  // a one-off maintenance repair, not a hot path, so an identical repeat
  // UPDATE on a no-op re-run is a non-issue; contentChanged is kept only as
  // the result's reporting/log indicator (see RewindContaminatedDisruptionResult).
  await trx
    .updateTable('disruptions')
    .set({
      status: restoredStatus,
      deleted_at: restoredDeletedAt,
      last_changed_at: restoredLastChangedAt,
      category_id: normalized.categoryId,
      kind: normalized.kind,
      classifier_version: normalized.classifierVersion,
      is_news: normalized.isNews,
      is_stop_change: normalized.isStopChange,
      title: keptVersion.title,
      description: normalized.description,
      description_html: keptVersion.description_html,
      start_time: keptVersion.start_time,
      end_time: keptVersion.end_time,
      resume_time: keptVersion.resume_time,
      content_hash: restoredContentHash,
      grouping_key: restoredGroupingKey,
    })
    .where('id', '=', disruption.id)
    .execute()

  if (params.relatedLineNames !== undefined) {
    const modes = await listModes(trx)
    const lineIdByName = await resolveLineIds(
      trx,
      disruption.operator_id,
      modes,
      params.relatedLineNames,
    )
    const lineIds = params.relatedLineNames
      .map((name) => lineIdByName.get(name))
      .filter((id): id is number => id !== undefined)
    await replaceImpacts(trx, disruption.id, lineIds, null)
  }

  return {
    disruptionId: disruption.id,
    publicId: disruption.public_id,
    retiredExternalIds: params.retireExternalIds,
    deletedVersionNos,
    keptVersionNo: params.keepThroughVersion,
    contentChanged,
    splitOff,
  }
}

interface ActiveDisruptionSnapshotRow {
  id: number
  groupingKey: string
  startTime: Date | null
  /** Elevators never expire by time — see domain/member-lifecycle.ts. */
  kind: string
}

async function loadActiveDisruptionsInScope(
  trx: Transaction<DB>,
  providerId: string,
  categoryScope: CategoryScope,
): Promise<ActiveDisruptionSnapshotRow[]> {
  let query = trx
    .selectFrom('disruptions')
    .select(['id', 'grouping_key', 'start_time', 'kind'])
    .where('provider_id', '=', providerId)
    .where('status', '=', 'active')
    .orderBy('id')

  query =
    categoryScope === 'news'
      ? query.where('category_id', 'in', NEWS_SCOPE_CATEGORY_IDS)
      : query.where('category_id', 'not in', NEWS_SCOPE_CATEGORY_IDS)

  const rows = await query.execute()
  return rows.map((row) => ({
    id: row.id,
    groupingKey: row.grouping_key,
    startTime: row.start_time ? new Date(row.start_time) : null,
    kind: row.kind,
  }))
}

export interface ConsolidationParams {
  providerId: string
  categoryScope: CategoryScope
  /** Defaults to DEFAULT_GROUPING_WINDOW_SECONDS — see domain/duplicate-consolidation.ts. */
  windowSeconds?: number
  /** Same escape hatch as ImportBatchParams.deletionGuardMaxRatio, for the same reason. */
  maxDeletedRatio?: number
}

export interface ConsolidationResult {
  /** Duplicate rows removed (0 when blocked). */
  merged: number
  clusters: Array<{ canonicalPublicId: string; duplicatePublicIds: string[] }>
  blocked: boolean
  message: string | null
}

/**
 * Folds already-persisted duplicate Disruptions into one canonical row —
 * the repair step for splits that domain/grouping.ts's planGrouping
 * structurally cannot fix (it only ever clusters entries that are new to
 * the system). See domain/duplicate-consolidation.ts for the why and the
 * clustering predicate, and docs/adr/0015-duplicate-consolidation.md for
 * the decision to reintroduce legacy's equivalent step.
 *
 * Runs inside the caller's transaction so a partial merge can never be
 * observed — same reasoning as importDisruptionsBatch's own transaction.
 *
 * Guarded by the same isDeletionSafe() check that protects termination: a
 * broken feed that suddenly makes many entries hash identically must not
 * be able to collapse the active dataset into a handful of rows. When the
 * guard trips, nothing is merged and the reason is reported back rather
 * than thrown — identical to how deletion-guard blocking is surfaced.
 */
export async function consolidateDuplicateDisruptions(
  trx: Transaction<DB>,
  params: ConsolidationParams,
): Promise<ConsolidationResult> {
  let query = trx
    .selectFrom('disruptions')
    .select([
      'id',
      'public_id',
      'grouping_key',
      'title',
      'description',
      'start_time',
      'end_time',
      'confirmation_count',
      'provider_id',
      'category_id',
      'is_news',
    ])
    .where('provider_id', '=', params.providerId)
    .where('status', '=', 'active')

  query =
    params.categoryScope === 'news'
      ? query.where('category_id', 'in', NEWS_SCOPE_CATEGORY_IDS)
      : query.where('category_id', 'not in', NEWS_SCOPE_CATEGORY_IDS)

  const rows = await query.execute()
  // Lines of the active, non-acute stop notices — the extra rule for
  // notices that run the same text concurrently (Nachtrag 2026-12-02 zu
  // ADR-0015). Acute texts keep the time-window chain only.
  const stopNoticeIds = rows
    .filter(
      (row) =>
        isStopNotice({
          providerId: row.provider_id,
          categoryId: row.category_id,
          isNews: row.is_news,
        }) && isLongRunningNoticeText(row),
    )
    .map((row) => row.id)
  const linesById = new Map<number, string[]>()
  if (stopNoticeIds.length > 0) {
    const impactRows = await trx
      .selectFrom('disruption_impacts')
      .innerJoin('lines', 'lines.id', 'disruption_impacts.line_id')
      .select(['disruption_impacts.disruption_id', 'lines.name'])
      .where('disruption_impacts.disruption_id', 'in', stopNoticeIds)
      .execute()
    for (const r of impactRows) {
      linesById.set(r.disruption_id, [...(linesById.get(r.disruption_id) ?? []), r.name])
    }
  }
  const toSeconds = (value: Date | string | null) =>
    value ? Math.floor(new Date(value).getTime() / 1000) : null
  const candidates: ConsolidationCandidate[] = rows.map((row) => {
    const lines = [...eventLineSet(linesById.get(row.id))].sort()
    return {
      id: row.id,
      publicId: row.public_id,
      groupingKey: row.grouping_key,
      startTimeSeconds: toSeconds(row.start_time),
      confirmationCount: row.confirmation_count,
      stopNoticeLineKey: lines.length > 0 ? JSON.stringify(lines) : null,
      endTimeSeconds: toSeconds(row.end_time),
    }
  })

  const clusters = planConsolidation(candidates, params.windowSeconds)
  const duplicateCount = countDuplicates(clusters)

  if (duplicateCount === 0) {
    return { merged: 0, clusters: [], blocked: false, message: null }
  }

  if (
    !isDeletionSafe(candidates.length, duplicateCount, {
      maxDeletedRatio: params.maxDeletedRatio,
    })
  ) {
    const ratioPercent = candidates.length > 0 ? (duplicateCount / candidates.length) * 100 : 0
    return {
      merged: 0,
      clusters: [],
      blocked: true,
      message: `Zusammenfuehrung uebersprungen: ${duplicateCount} von ${candidates.length} aktiven Stoerungen (${ratioPercent.toFixed(0)}%) waeren zusammengefasst worden, wirkt wie ein fehlerhafter Feed.`,
    }
  }

  for (const cluster of clusters) {
    const duplicateIds = cluster.duplicates.map((d) => d.id)

    // The decisive step: without repointing the external references, the
    // very next import tick would match each duplicate's external id back
    // to a now-deleted row and recreate the split immediately.
    await trx
      .updateTable('external_references')
      .set({ entity_id: cluster.canonical.id })
      .where('entity_type', '=', 'disruption')
      .where('entity_id', 'in', duplicateIds)
      .execute()

    // Legacy numeric ids that already pointed at a duplicate must follow,
    // or those previously-indexed URLs would 404 after the delete below.
    await trx
      .updateTable('disruption_redirects')
      .set({ disruption_id: cluster.canonical.id })
      .where('disruption_id', 'in', duplicateIds)
      .execute()

    // Each duplicate's own slug keeps resolving, via ADR-0007's redirect
    // mechanism — `legacy_id` is a format-free text column, so a slug is
    // as valid a key here as a legacy numeric id.
    await trx
      .insertInto('disruption_redirects')
      .values(
        cluster.duplicates.map((d) => ({
          legacy_id: d.publicId,
          disruption_id: cluster.canonical.id,
        })),
      )
      .onConflict((oc) =>
        oc
          .column('legacy_id')
          .doUpdateSet((eb) => ({ disruption_id: eb.ref('excluded.disruption_id') })),
      )
      .execute()

    // ADR-0012: a display-only counter. Summing is the honest carry-over —
    // those confirmations were about this same real-world event.
    const transferred = cluster.duplicates.reduce((sum, d) => sum + d.confirmationCount, 0)
    if (transferred > 0) {
      await trx
        .updateTable('disruptions')
        .set((eb) => ({ confirmation_count: eb('confirmation_count', '+', transferred) }))
        .where('id', '=', cluster.canonical.id)
        .execute()
    }

    // Same union reasoning as aggregateGroupEntries/mergeProviderMeta's
    // doc above (ADR-0023): a duplicate row here can carry a
    // relatedStops/line association the canonical row doesn't, and the
    // hard delete below would otherwise silently drop it — this is the
    // legacy-split case planGrouping structurally can't fix, so unlike
    // the import-time paths above there is no other place this can be
    // caught. Read before the delete cascades away
    // the duplicates' own disruption_impacts rows.
    const allClusterIds = [cluster.canonical.id, ...duplicateIds]
    const providerMetaRows = await trx
      .selectFrom('disruptions')
      .select(['id', 'provider_meta'])
      .where('id', 'in', allClusterIds)
      .execute()
    const asProviderMeta = (value: unknown): Record<string, unknown> =>
      typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
    const mergedRelatedStops = unionRelatedStops(
      providerMetaRows.map((r) => asProviderMeta(r.provider_meta)),
    )
    if (mergedRelatedStops !== undefined) {
      const canonicalMeta = asProviderMeta(
        providerMetaRows.find((r) => r.id === cluster.canonical.id)?.provider_meta,
      )
      await trx
        .updateTable('disruptions')
        .set({
          provider_meta: JSON.stringify({ ...canonicalMeta, relatedStops: mergedRelatedStops }),
        })
        .where('id', '=', cluster.canonical.id)
        .execute()
    }

    const canonicalKindMetaRow = await trx
      .selectFrom('disruption_impacts')
      .select('kind_meta')
      .where('disruption_id', '=', cluster.canonical.id)
      .executeTakeFirst()
    const impactRows = await trx
      .selectFrom('disruption_impacts')
      .select('line_id')
      .where('disruption_id', 'in', allClusterIds)
      .execute()
    const mergedLineIds = [
      ...new Set(impactRows.map((r) => r.line_id).filter((id): id is number => id !== null)),
    ]
    await replaceImpacts(
      trx,
      cluster.canonical.id,
      mergedLineIds,
      (canonicalKindMetaRow?.kind_meta as ElevatorAttributes | null) ?? null,
    )

    await trx.deleteFrom('disruptions').where('id', 'in', duplicateIds).execute()
  }

  return {
    merged: duplicateCount,
    clusters: clusters.map((c) => ({
      canonicalPublicId: c.canonical.publicId,
      duplicatePublicIds: c.duplicates.map((d) => d.publicId),
    })),
    blocked: false,
    message: null,
  }
}

export interface ReclassifyResult {
  /** Rows with a stale classifier_version that were examined (and had their classifier_version bumped). */
  examined: number
  /** Of those, how many actually got a different kind/isStopChange — see domain/reclassification.ts. */
  changed: number
  outcomes: ReclassificationOutcome[]
}

/**
 * Re-runs the current classification rules against every disruption whose
 * `classifier_version` predates `targetVersion` — the reclassification job
 * ADR-0003 described but deferred until the first rule change actually
 * happened (see ADR-0016, domain/reclassification.ts). Unlike
 * consolidateDuplicateDisruptions, this never deletes a row, so it carries
 * no isDeletionSafe-style guard: the worst case is a batch of rows getting
 * a corrected `kind`/`is_stop_change`, which is itself recoverable by a
 * future classifier fix, not a data-loss risk.
 *
 * Deliberately not scoped to status:'active' or a provider — an
 * incorrectly classified deleted/archived disruption is still incorrect
 * in `GET /v1/disruptions?status=all`.
 *
 * Does not touch content_hash, disruption_versions, or last_changed_at —
 * computeContentHash (domain/content-hash.ts) never includes kind/
 * is_stop_change, so a reclassification must not create a spurious
 * DisruptionVersion or "Update" badge in the frontend.
 */
export async function reclassifyDisruptions(
  trx: Transaction<DB>,
  targetVersion: number = CLASSIFIER_VERSION,
): Promise<ReclassifyResult> {
  const rows = await trx
    .selectFrom('disruptions')
    .select([
      'id',
      'public_id',
      'category_id',
      'title',
      'resume_time',
      'kind',
      'is_stop_change',
      'classifier_version',
    ])
    .where('classifier_version', '<', targetVersion)
    .execute()

  const candidates: ReclassificationCandidate[] = rows.map((row) => ({
    id: row.id,
    publicId: row.public_id,
    categoryId: row.category_id,
    title: row.title,
    resumeTimeSeconds: row.resume_time
      ? Math.floor(new Date(row.resume_time).getTime() / 1000)
      : null,
    kind: row.kind,
    isStopChange: row.is_stop_change,
    classifierVersion: row.classifier_version,
  }))

  const outcomes = planReclassification(candidates, targetVersion)

  for (const outcome of outcomes) {
    await trx
      .updateTable('disruptions')
      .set({
        kind: outcome.to.kind,
        is_stop_change: outcome.to.isStopChange,
        classifier_version: targetVersion,
      })
      .where('id', '=', outcome.id)
      .execute()
  }

  return { examined: outcomes.length, changed: countChanged(outcomes), outcomes }
}

export interface PruneOrphanedMediaResult {
  /** disruption_media rows whose filename no longer appears in the owning disruption's description_html (e.g. WL swapped the image in an updated entry). */
  dbOrphansRemoved: number
}

/**
 * Self-pruning for mirrored news images (port of legacy's
 * delete_news_media()).
 * Deliberately NOT tied to a disruption's status: an ended disruption's
 * detail page stays reachable forever (archive, sitemap, NewsArticle
 * JSON-LD) and should keep showing its "Skizze" — a row is only pruned once
 * nothing references it anymore.
 *
 * A disruption_media row whose filename has fallen out of its disruption's
 * current description_html — e.g. downloadMedia() names files from the
 * source URL's hash, so when WL swaps a "Skizze" in an updated newsList
 * entry, the old filename is simply never referenced again.
 *
 * Since bytes now live directly in this row (migration 20260917100000),
 * there is no separate filesystem that can fall out of sync with the DB
 * anymore — the second stage this function used to need (orphaned files on
 * disk with no DB row at all) no longer applies: ON DELETE CASCADE removes
 * a disruption's media rows, bytes included, in the same transaction as the
 * disruption itself.
 */
export async function pruneOrphanedMedia(db: Kysely<DB>): Promise<PruneOrphanedMediaResult> {
  const rows = await db
    .selectFrom('disruption_media as m')
    .innerJoin('disruptions as d', 'd.id', 'm.disruption_id')
    .select(['m.id', 'm.filename', 'd.description_html'])
    .execute()

  const dbOrphans = rows.filter((row) => !row.description_html.includes(row.filename))
  if (dbOrphans.length > 0) {
    await db
      .deleteFrom('disruption_media')
      .where(
        'id',
        'in',
        dbOrphans.map((row) => row.id),
      )
      .execute()
  }

  return { dbOrphansRemoved: dbOrphans.length }
}

export interface BackfillMediaCandidate {
  externalId: string
  normalized: NormalizedEntry
  media: MediaToPersist[]
}

export type BackfillMediaOutcome =
  /** description_html/content_hash written, media rows persisted. */
  | 'updated'
  /** Matched, but description_html was already identical — nothing to do. */
  | 'no-change'
  /** Matched, but something besides description_html also differs — left for the regular import to handle, not this one-off's job. */
  | 'skipped-content-mismatch'
  /** No external_references row for this externalId — not something this backfill created. */
  | 'not-found'

export interface BackfillMediaResultRow {
  externalId: string
  publicId: string | null
  outcome: BackfillMediaOutcome
}

export interface BackfillMediaResult {
  updated: number
  rows: BackfillMediaResultRow[]
}

/**
 * One-off repair for disruptions whose `<img>` tags lost their `src` to a
 * since-widened MEDIA_ALLOWED_HOSTS (see env.ts's history comment and
 * ADR-0018): re-mirrors media and rewrites `description_html` +
 * `content_hash` for rows that are otherwise byte-for-byte unchanged from
 * what's already stored — deliberately narrower than the regular import
 * path (upsertDisruptionContent), which would also insert a
 * disruption_versions row and bump last_changed_at. A successfully
 * re-mirrored image is not an editorial change to the disruption; it must
 * not manufacture a text-identical "Update" entry in the public history or
 * move last_changed_at.
 *
 * `candidates` must already be through mirrorExternalImages + normalizeEntry
 * — same pipeline the regular news import job runs (see
 * cli/backfill-news-media.ts). The match is deliberately strict: title,
 * plaintext description, status, and all three timestamps must be
 * identical to what's stored — the *only* permitted difference is
 * description_html having a working `<img src>` where it didn't before. If
 * anything else differs too (a genuine content change happened in the
 * meantime), the row is skipped here and left for the next regular import
 * tick, which will pick it up (and correctly version it) on its own.
 */
export async function backfillNewsMedia(
  trx: Transaction<DB>,
  providerId: string,
  candidates: BackfillMediaCandidate[],
): Promise<BackfillMediaResult> {
  const externalIds = candidates.map((c) => c.externalId)
  const existingRefs =
    externalIds.length > 0
      ? await trx
          .selectFrom('external_references')
          .select(['external_id', 'entity_id'])
          .where('entity_type', '=', 'disruption')
          .where('provider_id', '=', providerId)
          .where('external_id', 'in', externalIds)
          // ADR-0024: a retired mapping (see retireExternalReference) must
          // never match here — only the currently live mapping for an
          // external_id (at most one, enforced by migration 20260919120000's
          // partial unique index) decides which Disruption a reused id
          // currently points to. Without this filter, an external_id that
          // has already been through one retire-and-split cycle would
          // resolve to whichever of its two rows the query happens to
          // return first — silently backfilling media onto the wrong,
          // historical disruption. Same fix as importDisruptionsBatch's
          // existingDisruptionIdByExternalId lookup and findDivergedGroups's
          // member query below.
          .where('retired_at', 'is', null)
          .execute()
      : []
  const disruptionIdByExternalId = new Map(existingRefs.map((r) => [r.external_id, r.entity_id]))

  const sameTime = (stored: Date | null, fresh: Date | null): boolean =>
    stored === null || fresh === null
      ? stored === null && fresh === null
      : stored.getTime() === fresh.getTime()

  const rows: BackfillMediaResultRow[] = []
  let updated = 0

  for (const candidate of candidates) {
    const disruptionId = disruptionIdByExternalId.get(candidate.externalId)
    if (disruptionId === undefined) {
      rows.push({ externalId: candidate.externalId, publicId: null, outcome: 'not-found' })
      continue
    }

    const current = await trx
      .selectFrom('disruptions')
      .select([
        'public_id',
        'title',
        'description',
        'description_html',
        'status',
        'start_time',
        'end_time',
        'resume_time',
      ])
      .where('id', '=', disruptionId)
      .executeTakeFirstOrThrow()

    const contentOtherwiseUnchanged =
      current.status === 'active' &&
      current.title === candidate.normalized.title &&
      current.description === candidate.normalized.description &&
      sameTime(current.start_time, candidate.normalized.startTime) &&
      sameTime(current.end_time, candidate.normalized.endTime) &&
      sameTime(current.resume_time, candidate.normalized.resumeTime)

    if (!contentOtherwiseUnchanged) {
      rows.push({
        externalId: candidate.externalId,
        publicId: current.public_id,
        outcome: 'skipped-content-mismatch',
      })
      continue
    }

    if (current.description_html === candidate.normalized.descriptionHtml) {
      rows.push({
        externalId: candidate.externalId,
        publicId: current.public_id,
        outcome: 'no-change',
      })
      continue
    }

    await trx
      .updateTable('disruptions')
      .set({
        description_html: candidate.normalized.descriptionHtml,
        content_hash: candidate.normalized.contentHash,
      })
      .where('id', '=', disruptionId)
      .execute()

    await persistMedia(trx, disruptionId, candidate.media)

    updated++
    rows.push({ externalId: candidate.externalId, publicId: current.public_id, outcome: 'updated' })
  }

  return { updated, rows }
}

async function terminateDisruption(
  trx: Transaction<DB>,
  disruptionId: number,
  importRunId: number,
): Promise<void> {
  const current = await trx
    .selectFrom('disruptions')
    .selectAll()
    .where('id', '=', disruptionId)
    .executeTakeFirstOrThrow()

  const now = new Date()

  // Recomputed with status:'deleted' via the real computeContentHash —
  // not left as the row's old (status:'active') hash. If this disruption
  // reappears later with otherwise-identical content, normalizeEntry
  // always hashes it with status:'active' (an incoming feed entry is
  // inherently active by definition), so the two hashes must genuinely
  // differ for upsertDisruptionContent's contentHash comparison to detect
  // the reappearance and un-delete it — leaving the stale 'active' hash in
  // place would make that reappearance look like a no-op change.
  const deletedContentHash = computeContentHash({
    categoryId: current.category_id,
    title: current.title,
    description: current.description,
    descriptionHtml: current.description_html,
    status: 'deleted',
    startTime: current.start_time ? current.start_time.toISOString() : null,
    endTime: current.end_time ? current.end_time.toISOString() : null,
    resumeTime: current.resume_time ? current.resume_time.toISOString() : null,
  })

  await trx
    .updateTable('disruptions')
    .set({
      status: 'deleted',
      deleted_at: now,
      last_changed_at: now,
      content_hash: deletedContentHash,
    })
    .where('id', '=', disruptionId)
    .execute()

  const maxVersion = await trx
    .selectFrom('disruption_versions')
    .select(({ fn }) => fn.max('version_no').as('max'))
    .where('disruption_id', '=', disruptionId)
    .executeTakeFirst()

  await trx
    .insertInto('disruption_versions')
    .values({
      disruption_id: disruptionId,
      version_no: (maxVersion?.max ?? 0) + 1,
      content_hash: deletedContentHash,
      title: current.title,
      description: current.description,
      description_html: current.description_html,
      status: 'deleted',
      start_time: current.start_time,
      end_time: current.end_time,
      resume_time: current.resume_time,
      import_run_id: importRunId,
    })
    .execute()
}

export type DivergedGroupMember = PersistedGroupMember

export type DivergedGroupStatus =
  | 'ok'
  | 'diverged-detected'
  | 'unresolved-members'
  | 'insufficient-data'
  /** ADR-0037: at least one member still carries a pre-v2 key that cannot be compared with the group's v2 keys — explicit, never folded into "no information". */
  | 'legacy-keys'

export interface DivergedGroupReport {
  disruptionId: number
  publicId: string
  members: DivergedGroupMember[]
  status: DivergedGroupStatus
  /** External ids whose own grouping_key has never been persisted (pre-migration 20260917110000, never reimported since) — their real divergence status is genuinely unknown, never guessed at. */
  unresolvedExternalIds: string[]
  /** ADR-0037: members left out of the comparison because their key is still in the legacy format (see db:backfill-grouping-key-v2). */
  legacyKeyExternalIds: string[]
}

/**
 * One-off, read-only scan for disruptions whose members have diverged (or
 * might have — see status) but were never re-examined by the live per-tick
 * kill-group check (ADR-0028), typically because the diverging member left
 * the feed before it could ever reimport again. Backs the ADR-0029 backfill
 * CLI (`pnpm db:split-diverged-disruptions`).
 *
 * Reuses resolveGroupSplitDecisions — the exact same rule
 * importDisruptionsBatch's live check applies — so this backfill can never
 * disagree with what the live self-heal would decide for the same data.
 */
export async function findDivergedGroups(
  trx: Transaction<DB>,
  params: { providerId: string; onlyPublicId?: string },
): Promise<DivergedGroupReport[]> {
  let disruptionQuery = trx
    .selectFrom('disruptions')
    .select(['id', 'public_id'])
    .where('provider_id', '=', params.providerId)
  if (params.onlyPublicId !== undefined) {
    disruptionQuery = disruptionQuery.where('public_id', '=', params.onlyPublicId)
  }
  const disruptionRows = await disruptionQuery.execute()
  if (disruptionRows.length === 0) {
    if (params.onlyPublicId !== undefined) {
      throw new Error(
        `findDivergedGroups: no disruption found with public_id "${params.onlyPublicId}"`,
      )
    }
    return []
  }
  const publicIdById = new Map(disruptionRows.map((r) => [r.id, r.public_id]))

  // Do not materialize disruptionRows as an `IN ($1, ...)` list here. A
  // provider can have more disruptions than PostgreSQL's bind-message
  // parameter limit, which made the repair CLI fail before it could inspect
  // any groups. Keep the provider/public-id scope in SQL instead so the query
  // uses a constant number of parameters regardless of the dataset size.
  let memberQuery = trx
    .selectFrom('external_references as ref')
    .innerJoin('disruptions as disruption', 'disruption.id', 'ref.entity_id')
    .select([
      'ref.entity_id as entity_id',
      'ref.external_id as external_id',
      'ref.grouping_key as grouping_key',
      'ref.first_seen_at as first_seen_at',
    ])
    .where('ref.entity_type', '=', 'disruption')
    .where('ref.provider_id', '=', params.providerId)
    .where('disruption.provider_id', '=', params.providerId)
    // ADR-0024: a retired mapping (retireExternalReference) never changes
    // entity_id, so without this filter a member that has since split off
    // into its own Disruption would still be counted here as a current
    // member of the group it left — making an otherwise intact group look
    // diverged. importDisruptionsBatch's allMembersByDisruptionId query
    // (kill-group, ADR-0028) has the identical filter for the identical
    // reason.
    .where('ref.retired_at', 'is', null)
  if (params.onlyPublicId !== undefined) {
    memberQuery = memberQuery.where('disruption.public_id', '=', params.onlyPublicId)
  }
  const memberRows = await memberQuery.execute()

  const membersByDisruptionId = new Map<number, DivergedGroupMember[]>()
  for (const row of memberRows) {
    const list = membersByDisruptionId.get(row.entity_id) ?? []
    list.push({
      externalId: row.external_id,
      groupingKey: row.grouping_key,
      firstSeenSeconds: Math.floor(new Date(row.first_seen_at).getTime() / 1000),
    })
    membersByDisruptionId.set(row.entity_id, list)
  }

  const reports: DivergedGroupReport[] = []
  for (const [disruptionId, members] of membersByDisruptionId) {
    if (members.length <= 1) {
      continue
    }
    const publicId = publicIdById.get(disruptionId)
    if (publicId === undefined) {
      continue
    }

    const unresolvedExternalIds = members
      .filter((m) => m.groupingKey === null)
      .map((m) => m.externalId)
    const resolvedCount = members.length - unresolvedExternalIds.length

    const legacyIds = legacyKeyExternalIds(members, new Map())
    let status: DivergedGroupStatus
    if (resolvedCount === 0) {
      status = 'insufficient-data'
    } else {
      const decisions = resolveGroupSplitDecisions(members, new Map())
      const hasSplit = decisions.some((d) => d.type === 'split')
      status = hasSplit
        ? 'diverged-detected'
        : legacyIds.length > 0
          ? 'legacy-keys'
          : unresolvedExternalIds.length > 0
            ? 'unresolved-members'
            : 'ok'
    }

    reports.push({
      disruptionId,
      publicId,
      members,
      status,
      unresolvedExternalIds,
      legacyKeyExternalIds: legacyIds,
    })
  }

  return reports
}

/**
 * Materializes one already-decided split cluster (members sharing the same
 * new grouping key, split out of a group they no longer belong with) as a
 * brand-new Disruption — its own slug, its own version history starting
 * fresh from this point. Used both by importDisruptionsBatch's live
 * kill-group check (ADR-0028) and by the one-off backfill CLI (ADR-0029)
 * for groups that diverged before that check existed, so there is exactly
 * one code path that creates a split-off Disruption rather than two
 * drift-prone copies of the same logic.
 */
export interface ContaminationMember {
  externalId: string
  firstSeenAt: Date
  lastSeenAt: Date
  retiredAt: Date | null
  groupingKey: string | null
  groupingKeyVersion: 'v2' | 'legacy' | null
  presence: MemberPresenceState | undefined
  content: EventContent | null
}

export interface ContaminationMoveProposal {
  externalId: string
  /** Why this reference is proposed: its own stored content names the later event, or — without stored content — it was still seen after the cut. */
  basis: 'member-content' | 'heuristic-last-seen-after-cut'
}

export interface ContaminationCandidate {
  disruptionId: number
  publicId: string
  status: 'active' | 'deleted'
  categoryId: number
  lineNames: string[]
  plan: HistorySplitPlan
  versionsBefore: Array<{ versionNo: number; validFrom: Date; title: string }>
  versionsAfter: Array<{ versionNo: number; validFrom: Date; title: string }>
  members: ContaminationMember[]
  proposedMoves: ContaminationMoveProposal[]
  /** Slug v3 (ADR-0051) for the part after the cut; the code is drawn again by the repair, so the final id differs. */
  plannedPublicId: string
  /** The last successful import run of the same source before the cut — basis for the old reference's reconstructed last_seen_at (ADR-0037); null if pruned/unknown. */
  lastImportRunBeforeCut: { id: number; startedAt: Date } | null
}

/**
 * ADR-0037 read-only scan (`pnpm db:report-contaminated-disruptions`): every
 * Disruption whose version history switches from one real event to another
 * (history-contamination.ts), with everything needed to review a
 * repair — members incl. retired ones, segments, versions on either side of
 * the cut, the planned new public id and which references would move.
 *
 * Never writes. Versions are read per id range of Disruptions (constant
 * number of bind parameters, the lesson from issue #27); detail queries run
 * only for actual candidates.
 */
export async function findContaminatedDisruptions(
  trx: Transaction<DB>,
  params: { providerId: string; onlyPublicId?: string; since?: Date; batchSize?: number },
): Promise<ContaminationCandidate[]> {
  const batchSize = params.batchSize ?? 500
  const candidates: ContaminationCandidate[] = []

  let lastId = 0
  for (;;) {
    let batchQuery = trx
      .selectFrom('disruptions')
      .select(['id', 'public_id', 'status', 'category_id'])
      .where('provider_id', '=', params.providerId)
      .where('id', '>', lastId)
      .orderBy('id')
      .limit(batchSize)
    if (params.onlyPublicId !== undefined) {
      batchQuery = batchQuery.where('public_id', '=', params.onlyPublicId)
    }
    if (params.since !== undefined) {
      // Any content change after `since` bumps last_changed_at, so a
      // contamination inside the window always passes this filter.
      batchQuery = batchQuery.where('last_changed_at', '>=', params.since)
    }
    const disruptions = await batchQuery.execute()
    if (disruptions.length === 0) break
    const fromId = Number(disruptions[0]!.id)
    lastId = Number(disruptions[disruptions.length - 1]!.id)

    const versionRows = await trx
      .selectFrom('disruption_versions')
      .select([
        'disruption_id',
        'version_no',
        'title',
        'description',
        'valid_from',
        'import_run_id',
      ])
      .where('disruption_id', '>=', fromId)
      .where('disruption_id', '<=', lastId)
      .orderBy('disruption_id')
      .orderBy('version_no')
      .execute()
    const versionsByDisruption = new Map<number, HistoryVersion[]>()
    for (const row of versionRows) {
      const id = Number(row.disruption_id)
      const list = versionsByDisruption.get(id) ?? []
      list.push({
        versionNo: row.version_no,
        title: row.title,
        description: row.description,
        validFrom: new Date(row.valid_from),
        importRunId: row.import_run_id === null ? null : Number(row.import_run_id),
      })
      versionsByDisruption.set(id, list)
    }

    for (const disruption of disruptions) {
      const versions = versionsByDisruption.get(Number(disruption.id)) ?? []
      const plan = planHistorySplit(versions)
      if (plan.cut === null) continue
      candidates.push(
        await describeContamination(trx, {
          disruptionId: Number(disruption.id),
          publicId: disruption.public_id,
          status: disruption.status,
          categoryId: disruption.category_id,
          providerId: params.providerId,
          versions,
          plan,
        }),
      )
    }
  }

  if (params.onlyPublicId !== undefined && candidates.length === 0) {
    const exists = await trx
      .selectFrom('disruptions')
      .select('id')
      .where('public_id', '=', params.onlyPublicId)
      .executeTakeFirst()
    if (!exists) {
      throw new Error(
        `findContaminatedDisruptions: no disruption found with public_id "${params.onlyPublicId}"`,
      )
    }
  }
  return candidates
}

async function describeContamination(
  trx: Transaction<DB>,
  input: {
    disruptionId: number
    publicId: string
    status: 'active' | 'deleted'
    categoryId: number
    providerId: string
    versions: HistoryVersion[]
    plan: HistorySplitPlan
  },
): Promise<ContaminationCandidate> {
  const cut = input.plan.cut!
  const summary = (v: HistoryVersion) => ({
    versionNo: v.versionNo,
    validFrom: v.validFrom,
    title: v.title,
  })
  const versionsBefore = input.versions
    .filter((v) => v.versionNo <= cut.keepThroughVersion)
    .map(summary)
  const versionsAfter = input.versions
    .filter((v) => v.versionNo > cut.keepThroughVersion)
    .map(summary)

  const memberRows = await trx
    .selectFrom('external_references as ref')
    .leftJoin('disruption_member_state as state', 'state.external_reference_id', 'ref.id')
    .select([
      'ref.external_id as external_id',
      'ref.first_seen_at as first_seen_at',
      'ref.last_seen_at as last_seen_at',
      'ref.retired_at as retired_at',
      'ref.grouping_key as grouping_key',
      'state.external_reference_id as state_id',
      'state.is_present as is_present',
      'state.missing_since_at as missing_since_at',
      'state.title as state_title',
      'state.description as state_description',
      'state.line_names as state_line_names',
    ])
    .where('ref.entity_type', '=', 'disruption')
    .where('ref.entity_id', '=', input.disruptionId)
    .orderBy('ref.first_seen_at')
    .execute()
  const members: ContaminationMember[] = memberRows.map((row) => ({
    externalId: row.external_id,
    firstSeenAt: new Date(row.first_seen_at),
    lastSeenAt: new Date(row.last_seen_at),
    retiredAt: row.retired_at === null ? null : new Date(row.retired_at),
    groupingKey: row.grouping_key,
    groupingKeyVersion:
      row.grouping_key === null ? null : parseGroupingKey(row.grouping_key).version,
    presence: toPresenceState(row.state_id, row.is_present, row.missing_since_at),
    content:
      row.state_title !== null && row.state_description !== null
        ? {
            title: row.state_title,
            description: row.state_description,
            lineNames: row.state_line_names ?? [],
          }
        : null,
  }))

  const kept = input.versions.find((v) => v.versionNo === cut.keepThroughVersion)!
  const foreign = input.versions.find((v) => v.versionNo === cut.firstForeignVersion)!
  // A live member belongs to everything after the cut (which moves as a
  // whole and is scanned again) unless its own content still names the
  // kept event. Without evidence either way, fall back to "still seen after
  // the cut" — labelled as a heuristic in the report.
  const proposedMoves: ContaminationMoveProposal[] = []
  for (const member of members) {
    if (member.retiredAt !== null) continue
    const identity = member.content === null ? 'unknown' : assessEventIdentity(kept, member.content)
    if (identity === 'different') {
      proposedMoves.push({ externalId: member.externalId, basis: 'member-content' })
    } else if (identity === 'unknown' && member.lastSeenAt.getTime() >= cut.divergedAt.getTime()) {
      proposedMoves.push({ externalId: member.externalId, basis: 'heuristic-last-seen-after-cut' })
    }
  }

  const lineRows = await trx
    .selectFrom('disruption_impacts')
    .innerJoin('lines', 'lines.id', 'disruption_impacts.line_id')
    .select('lines.name')
    .where('disruption_impacts.disruption_id', '=', input.disruptionId)
    .orderBy('disruption_impacts.sort_order')
    .execute()
  const lineNames = [...new Set(lineRows.map((row) => row.name))]

  // Planned only for the report; the repair (splitOffForeignVersions) draws its own code.
  const plannedPublicId = await generateUniqueSlug(trx, {
    lineNames,
    title: foreign.title,
    providerId: input.providerId,
    firstSeenAt: new Date(foreign.validFrom),
  })

  let lastImportRunBeforeCut: ContaminationCandidate['lastImportRunBeforeCut'] = null
  if (cut.divergedImportRunId !== null) {
    const run = await trx
      .selectFrom('import_runs as previous')
      .innerJoin('import_runs as foreign', 'foreign.source', 'previous.source')
      .select(['previous.id as id', 'previous.started_at as started_at'])
      .where('foreign.id', '=', cut.divergedImportRunId)
      .where('previous.status', '=', 'success')
      .where('previous.started_at', '<', cut.divergedAt)
      .orderBy('previous.started_at', 'desc')
      .limit(1)
      .executeTakeFirst()
    if (run) lastImportRunBeforeCut = { id: Number(run.id), startedAt: new Date(run.started_at) }
  }

  return {
    disruptionId: input.disruptionId,
    publicId: input.publicId,
    status: input.status,
    categoryId: input.categoryId,
    lineNames,
    plan: input.plan,
    versionsBefore,
    versionsAfter,
    members,
    proposedMoves,
    plannedPublicId,
    lastImportRunBeforeCut,
  }
}

export interface GroupingKeyBackfillResult {
  disruptionsScanned: number
  disruptionsUpdated: number
  disruptionsAlreadyV2: number
  /** Stored legacy key did not reproduce from the stored fields (e.g. provider_meta rewritten later) — v2 is still derived from the row's current text, but reported. */
  disruptionsLegacyMismatch: number
  referencesUpdated: number
  /** References whose legacy key differs from their Disruption's — their own text is unknown, so they stay explicitly `legacy`. */
  referencesRemainingLegacy: number
}

function groupingKeyInputOf(row: {
  category_id: number
  title: string
  description: string
  provider_meta: unknown
}) {
  const meta = (row.provider_meta ?? {}) as { priority?: unknown; owner?: unknown }
  return {
    categoryId: row.category_id,
    // Same coercion as normalizer.ts, so the recomputed key matches what an
    // import of the same content would write.
    priority: typeof meta.priority === 'number' ? meta.priority : null,
    owner: typeof meta.owner === 'string' ? meta.owner : null,
    title: row.title,
    description: row.description,
    deleted: false,
  }
}

/**
 * ADR-0037 one-off backfill (`pnpm db:backfill-grouping-key-v2`): rewrites
 * every Disruption's grouping key into the v2 format, derived from its own
 * stored category/title/description/provider_meta — active and historical
 * rows alike, so neither consolidation nor the contamination report has to
 * treat old rows as "unknown".
 *
 * A member reference only gets the v2 key when its own legacy key equals
 * its Disruption's legacy key: the key hashes the text, so equality proves
 * the member last carried exactly the Disruption's text. Every other legacy
 * member key is left as it is — explicitly `legacy`, counted, never guessed.
 *
 * Batched by id range; each batch writes through `unnest` arrays, so the
 * number of bind parameters stays constant regardless of the data size
 * (the lesson from issue #27). Idempotent: a second run finds only v2 keys.
 */
export async function backfillGroupingKeysV2(
  trx: Transaction<DB>,
  params: { batchSize?: number } = {},
): Promise<GroupingKeyBackfillResult> {
  const batchSize = params.batchSize ?? 500
  const result: GroupingKeyBackfillResult = {
    disruptionsScanned: 0,
    disruptionsUpdated: 0,
    disruptionsAlreadyV2: 0,
    disruptionsLegacyMismatch: 0,
    referencesUpdated: 0,
    referencesRemainingLegacy: 0,
  }

  let lastId = 0
  for (;;) {
    const rows = await trx
      .selectFrom('disruptions')
      .select(['id', 'category_id', 'title', 'description', 'provider_meta', 'grouping_key'])
      .where('id', '>', lastId)
      .orderBy('id')
      .limit(batchSize)
      .execute()
    if (rows.length === 0) break
    lastId = Number(rows[rows.length - 1]!.id)
    result.disruptionsScanned += rows.length

    const ids: number[] = []
    const oldKeys: string[] = []
    const newKeys: string[] = []
    for (const row of rows) {
      if (parseGroupingKey(row.grouping_key).version === 'v2') {
        result.disruptionsAlreadyV2++
        continue
      }
      const input = groupingKeyInputOf(row)
      if (computeLegacyGroupingKey(input) !== row.grouping_key) {
        result.disruptionsLegacyMismatch++
      }
      ids.push(Number(row.id))
      oldKeys.push(row.grouping_key)
      newKeys.push(computeGroupingKey(input))
    }
    if (ids.length === 0) continue

    const references = await sql<{ updated: string }>`
      WITH updated AS (
        UPDATE external_references AS ref
        SET grouping_key = batch.new_key
        FROM unnest(${ids}::bigint[], ${oldKeys}::text[], ${newKeys}::text[])
          AS batch(id, old_key, new_key)
        WHERE ref.entity_type = 'disruption'
          AND ref.entity_id = batch.id
          AND ref.grouping_key = batch.old_key
        RETURNING 1
      )
      SELECT count(*)::text AS updated FROM updated
    `.execute(trx)
    result.referencesUpdated += Number(references.rows[0]?.updated ?? 0)

    await sql`
      UPDATE disruptions AS d
      SET grouping_key = batch.new_key
      FROM unnest(${ids}::bigint[], ${newKeys}::text[]) AS batch(id, new_key)
      WHERE d.id = batch.id
    `.execute(trx)
    result.disruptionsUpdated += ids.length
  }

  const remaining = await sql<{ remaining: string }>`
    SELECT count(*)::text AS remaining
    FROM external_references
    WHERE entity_type = 'disruption'
      AND grouping_key IS NOT NULL
      AND grouping_key NOT LIKE ${GROUPING_KEY_V2_PREFIX + '%'}
  `.execute(trx)
  result.referencesRemainingLegacy = Number(remaining.rows[0]?.remaining ?? 0)

  return result
}

/**
 * Clusters identity-diverged entries of a source without grouping the way
 * the import always did: per Disruption they left, by grouping key.
 */
function groupByDisruptionAndKey(
  pool: ReadonlyArray<{ fromDisruptionId: string; entry: ImportEntry }>,
): { entryKeys: string[] }[] {
  const clusters = new Map<string, string[]>()
  for (const { fromDisruptionId, entry } of pool) {
    const key = `${fromDisruptionId}\u0000${entry.normalized.groupingKey}`
    const list = clusters.get(key) ?? []
    list.push(entry.normalized.externalId)
    clusters.set(key, list)
  }
  return [...clusters.values()].map((entryKeys) => ({ entryKeys }))
}

export async function insertSplitDisruption(
  trx: Transaction<DB>,
  params: {
    entries: ImportEntry[]
    lineIdByName: Map<string, number>
    /** `null` for the one-off backfill CLI (ADR-0029), which isn't itself a tracked provider import run. */
    importRunId: number | null
    /** The import tick's fixed observation instant; the CLI backfill passes nothing (now). */
    observedAt?: Date
  },
): Promise<{ disruptionId: number }> {
  const { entries, lineIdByName, importRunId } = params
  const observedAt = params.observedAt ?? new Date()
  const anchor = pickGroupRepresentative(entries, null)
  if (!anchor) {
    throw new Error('insertSplitDisruption: entries must not be empty')
  }
  const aggregated = aggregateGroupEntries(entries, lineIdByName)
  const anchorNormalized = withAggregatedTimes(
    withAggregatedRelatedStops(anchor.normalized, aggregated.relatedStops),
    aggregated.times,
  )
  const { disruptionId } = await upsertDisruptionContent(
    trx,
    null,
    {
      lineNames: anchor.normalized.relatedLineNames,
      title: anchor.normalized.title,
      startTimeSeconds: anchor.normalized.startTime
        ? Math.floor(anchor.normalized.startTime.getTime() / 1000)
        : null,
    },
    anchorNormalized,
    aggregated.lineIds,
    importRunId,
  )
  for (const entry of entries) {
    await recordMemberSighting(trx, disruptionId, entry, observedAt, importRunId)
    await persistMedia(trx, disruptionId, entry.media)
  }
  return { disruptionId }
}

export async function importDisruptionsBatch(
  db: Kysely<DB>,
  params: ImportBatchParams,
): Promise<ImportBatchResult> {
  return db.transaction().execute(async (trx) => {
    let created = 0
    let changed = 0
    let unchanged = 0

    // Single fixed instant for every ADR-0024 continuity check this batch
    // runs (see domain/external-id-continuity.ts) — every entry in one
    // import tick is judged as arriving "now" at the same moment, rather
    // than drifting across the batch's own wall-clock duration.
    const importObservedAt = params.observedAt ?? new Date()

    // Captured once, before any insert/update in this run — the
    // deletion-guard ratio (see isDeletionSafe below) must be measured
    // against the *pre-import* active baseline, matching legacy's
    // `count($all_disruption_ids)` snapshot taken before any writes. Querying this after this run's own
    // inserts would inflate the denominator with disruptions this very
    // run just created, making the ratio artificially safer.
    const activeBeforeScope = await loadActiveDisruptionsInScope(
      trx,
      params.providerId,
      params.categoryScope,
    )

    const uniqueLineNames = [
      ...new Set(params.entries.flatMap((e) => e.normalized.relatedLineNames)),
    ]
    const lineIdByName = await resolveLineIds(trx, params.operatorId, params.modes, uniqueLineNames)

    const externalIds = params.entries.map((e) => e.normalized.externalId)
    const existingRefs =
      externalIds.length > 0
        ? await trx
            .selectFrom('external_references')
            // ADR-0035/ADR-0037: this reference's own member state as it
            // stood before this tick — the continuity check below judges a
            // reused id by its own presence and its own last content, never
            // by the group's aggregated values. Read here, before any of this
            // tick's writes (recordMemberSighting resets both).
            .leftJoin(
              'disruption_member_state',
              'disruption_member_state.external_reference_id',
              'external_references.id',
            )
            .select([
              'external_references.external_id as external_id',
              'external_references.entity_id as entity_id',
              'external_references.grouping_key as grouping_key',
              'disruption_member_state.external_reference_id as state_id',
              'disruption_member_state.is_present as is_present',
              'disruption_member_state.missing_since_at as missing_since_at',
              'disruption_member_state.end_time as state_end_time',
              'disruption_member_state.resume_time as state_resume_time',
              'disruption_member_state.title as state_title',
              'disruption_member_state.description as state_description',
              'disruption_member_state.line_names as state_line_names',
            ])
            .where('entity_type', '=', 'disruption')
            .where('provider_id', '=', params.providerId)
            .where('external_id', 'in', externalIds)
            // ADR-0024: a retired mapping (see retireExternalReference)
            // must never match here — only the currently live mapping for
            // an external_id (at most one, enforced by migration
            // 20260919120000's partial unique index) decides which
            // Disruption a reused id currently points to. Without this
            // filter, an external_id that has already been through one
            // retire-and-split cycle would resolve to whichever of its two
            // rows the query happens to return first.
            .where('retired_at', 'is', null)
            .execute()
        : []
    const existingDisruptionIdByExternalId = new Map(
      existingRefs.map((r) => [r.external_id, r.entity_id]),
    )
    // Pre-tick member state per known external_id (ADR-0037).
    const previousMemberByExternalId = new Map<string, PreviousMember>(
      existingRefs.map((r) => [
        r.external_id,
        {
          groupingKey: r.grouping_key,
          presence: toPresenceState(r.state_id, r.is_present, r.missing_since_at),
          content:
            r.state_title !== null && r.state_description !== null
              ? {
                  title: r.state_title,
                  description: r.state_description,
                  lineNames: r.state_line_names ?? [],
                }
              : null,
          endTime: r.state_end_time,
          resumeTime: r.state_resume_time,
          missingSinceAt: r.missing_since_at,
        },
      ]),
    )

    const touchedDisruptionIds = new Set<number>()
    // ADR-0024: disruptionIds that lost at least one external_id to a
    // detected identity divergence this tick — deliberately excluded from
    // the deletion guard's ratio check below (see the termination step).
    // A confidently-decided replacement is not the "feed looks broken"
    // ambiguity that guard exists to protect against; lumping it in with
    // genuinely-missing entries could, at scale, make the guard block the
    // very termination this feature just decided on, leaving old and new
    // disruptions both active.
    const identityRetiredDisruptionIds = new Set<number>()
    // Identity-diverged entries of this tick, from every old Disruption —
    // see the known-entries loop and the clustering step right after it.
    const identityDivergedPool: { fromDisruptionId: string; entry: ImportEntry }[] = []

    const knownEntries = params.entries.filter((e) =>
      existingDisruptionIdByExternalId.has(e.normalized.externalId),
    )
    const newEntries = params.entries.filter(
      (e) => !existingDisruptionIdByExternalId.has(e.normalized.externalId),
    )

    // --- known entries: straightforward update-or-noop -------------------
    // Grouped by target disruptionId first (not processed one raw entry at
    // a time) — an already-grouped multi-member disruption has every
    // member reprocessed as a "known" entry on every subsequent tick, so
    // without this grouping each member's own upsertDisruptionContent call
    // would overwrite the previous member's line/relatedStops union with
    // just its own (see aggregateGroupEntries's doc) on every single
    // import, not only at group-creation time.
    //
    // Keyed by String(disruptionId) purely as a lookup key — disruptionId
    // itself is passed through to upsertDisruptionContent/
    // touchedDisruptionIds completely unconverted, in whatever type it
    // naturally comes back as (external_references.entity_id is bigint,
    // which the pg driver returns as a string, not a number — see
    // platform/database/types.ts's asymmetric-ColumnType doc and
    // ADR-0013's identical finding for monitor_stations.id). Coercing it
    // to a real number here once broke the *unrelated* deletion-guard
    // check below (`activeBeforeScope`'s `d.id` is the same kind of
    // string-typed bigint, compared against touchedDisruptionIds by
    // strict equality) — every known disruption looked "missing from the
    // feed" and got wrongly terminated. String(...) as a Map key sidesteps
    // that entirely by never changing the value actually used downstream.
    const knownEntriesByDisruptionId = new Map<
      string,
      { disruptionId: number; entries: ImportEntry[] }
    >()
    for (const entry of knownEntries) {
      const disruptionId = existingDisruptionIdByExternalId.get(entry.normalized.externalId)
      if (disruptionId === undefined) {
        continue
      }
      const key = String(disruptionId)
      const cluster = knownEntriesByDisruptionId.get(key)
      if (cluster) {
        cluster.entries.push(entry)
      } else {
        knownEntriesByDisruptionId.set(key, { disruptionId, entries: [entry] })
      }
    }
    // Kill-group check (ADR-0028, domain/group-split.ts): a disruptionId's
    // group can have drifted apart since it was first grouped — read every
    // known member's own persisted grouping_key, not just this tick's fresh
    // entries, so a member that stays silent for a few ticks is still
    // correctly weighed against the group's other members next time it does
    // appear. Batched once for every disruptionId touched by known entries
    // this tick, not per-disruption, to avoid an N+1 query.
    const knownDisruptionIds = [...knownEntriesByDisruptionId.values()].map((v) => v.disruptionId)
    const allMembersByDisruptionId = new Map<number, PersistedGroupMember[]>()
    if (knownDisruptionIds.length > 0) {
      const memberRows = await trx
        .selectFrom('external_references')
        .select(['entity_id', 'external_id', 'grouping_key', 'first_seen_at'])
        .where('entity_type', '=', 'disruption')
        .where('provider_id', '=', params.providerId)
        .where('entity_id', 'in', knownDisruptionIds)
        // ADR-0024: a retired mapping (retireExternalReference) never
        // changes entity_id, so without this filter a member that has
        // already split off into its own Disruption (identity divergence,
        // or an earlier kill-group split) still shows up here as if it were
        // a current member of the group it left — feeding its stale
        // grouping_key and first_seen_at into resolveGroupSplitDecisions/
        // planGroupSplit below and risking an incorrect kill-group split on
        // a genuinely intact group. Same fix as findDivergedGroups's member
        // query (below) and backfillNewsMedia's external_references lookup.
        .where('retired_at', 'is', null)
        .execute()
      for (const row of memberRows) {
        const list = allMembersByDisruptionId.get(row.entity_id) ?? []
        list.push({
          externalId: row.external_id,
          // Pre-migration rows (never seen an import tick since
          // 20260917110000) have no persisted value yet — left as `null`
          // rather than falling back to the disruption's own "last writer
          // wins" grouping_key, which reflects whichever member happens to
          // reimport most often and can therefore mask genuine divergence
          // from a less active member (see docs/adr/0029). A `null` member
          // is excluded from the comparison below instead of guessed at.
          groupingKey: row.grouping_key,
          firstSeenSeconds: Math.floor(new Date(row.first_seen_at).getTime() / 1000),
        })
        allMembersByDisruptionId.set(row.entity_id, list)
      }
    }

    // ADR-0024/ADR-0037 continuity check: each known disruptionId's
    // pre-this-tick state — batched once per disruptionId touched by known
    // entries this tick, same rationale as allMembersByDisruptionId above.
    // Read once, before this tick's own writes touch these rows, so the
    // comparison below is always against what the previous tick actually
    // left behind.
    const disruptionSnapshotById = new Map<number, DisruptionContinuitySnapshot>()
    if (knownDisruptionIds.length > 0) {
      const snapshotRows = await trx
        .selectFrom('disruptions')
        .select([
          'id',
          'status',
          'grouping_key',
          'title',
          'description',
          'kind',
          'is_news',
          'deleted_at',
        ])
        .where('id', 'in', knownDisruptionIds)
        .execute()
      for (const row of snapshotRows) {
        disruptionSnapshotById.set(row.id, {
          status: row.status,
          groupingKey: row.grouping_key,
          title: row.title,
          description: row.description,
          kind: row.kind,
          isNews: row.is_news,
          deletedAt: row.deleted_at,
        })
      }
    }
    // ADR-0037: judged by this external_id's own pre-tick presence and its
    // own last content — see external-id-continuity.ts for the rules.
    const continuityOf = (snapshot: DisruptionContinuitySnapshot, entry: ImportEntry) => {
      const previous = previousMemberByExternalId.get(entry.normalized.externalId)
      const previousContent = previousMemberContent(previous, snapshot)
      const incomingContent = {
        title: entry.normalized.title,
        description: entry.normalized.description,
        lineNames: entry.normalized.relatedLineNames,
      }
      const contentChanged = hasMemberContentChanged(previousContent, incomingContent)
      const resumable =
        previous !== undefined &&
        isWordIdenticalResumption({
          kind: snapshot.kind,
          isNews: snapshot.isNews,
          previousGroupingKey: previous.groupingKey,
          incomingGroupingKey: entry.normalized.groupingKey,
          previousContentKnown: previousContent !== null,
          contentChanged,
          endTime: previous.endTime,
          resumeTime: previous.resumeTime,
          endedAt:
            previous.missingSinceAt ?? (snapshot.status === 'deleted' ? snapshot.deletedAt : null),
          observedAt: importObservedAt,
        })
      return assessExternalIdContinuity({
        previous: {
          status: snapshot.status,
          presence: previous?.presence,
          content: previousContent,
          resumable,
        },
        incoming: {
          content: incomingContent,
          contentChanged,
        },
      })
    }

    for (const {
      disruptionId,
      entries: entriesForDisruption,
    } of knownEntriesByDisruptionId.values()) {
      // ADR-0024 continuity check runs FIRST, per known entry, against the
      // pre-this-tick snapshot — before ADR-0028's kill-group split (which
      // compares grouping keys) ever looks at these entries. Running it
      // only after kill-group (an earlier version of this check did) let a
      // reused external_id's own category jump — which also changes its
      // grouping key — get routed through the kill-group path instead:
      // planGroupSplit picks whichever member is globally oldest as the
      // group's "survivor" regardless of which key it carries, so a
      // diverged member that happens to be the oldest would make the
      // *genuinely continuing* members look like the ones that no longer
      // belong, splitting them off under a new Disruption while the
      // diverged content took over the original row. Separately,
      // insertSplitDisruption's own upsertExternalReference call moves
      // (repoints) the existing external_references row instead of
      // retiring it, losing the historical mapping ADR-0024 exists to keep. Assessing continuity first and
      // excluding diverged entries from the kill-group comparison pool
      // avoids both problems.
      const snapshot = disruptionSnapshotById.get(disruptionId)
      const identityContinuingEntries = snapshot
        ? entriesForDisruption.filter((e) => continuityOf(snapshot, e) !== 'diverged')
        : entriesForDisruption
      const identityDivergingEntries = snapshot
        ? entriesForDisruption.filter((e) => continuityOf(snapshot, e) === 'diverged')
        : []

      // Identity-diverging entries (ADR-0024): the old mapping is retired
      // first — never merged back into the Disruption it just left, and
      // deliberately not added to touchedDisruptionIds. If that Disruption
      // ends up with no other surviving member this tick, it now looks
      // "missing from the feed"; identityRetiredDisruptionIds (below) makes
      // sure the deletion-guarded termination step concludes it
      // unconditionally rather than folding it into the guard's
      // feed-completeness ratio, without this code ever touching its
      // title/description/history itself — exactly the invariant that the historical record stays unchanged. Retiring
      // before insertSplitDisruption's own upsertExternalReference call is
      // required: only once retired does the external_id fall outside the
      // partial unique index (migration 20260919120000), so the new mapping
      // can be inserted as a fresh row instead of colliding with it.
      //
      // The new Disruptions are created only after this loop, clustered
      // across ALL old Disruptions (identityDivergedPool below): many slots
      // can switch to the same new text in one tick — on 2026-11-25 WL put
      // one campaign text on ~76 stop displays whose slots had each carried
      // a different, already-ended notice. Clustering per old Disruption
      // made that 76 rows, which the duplicate consolidation then had to
      // fold back together and its deletion guard refused.
      for (const entry of identityDivergingEntries) {
        await retireExternalReference(
          trx,
          params.providerId,
          entry.normalized.externalId,
          disruptionId,
          importObservedAt,
        )
        identityDivergedPool.push({ fromDisruptionId: String(disruptionId), entry })
      }
      if (identityDivergingEntries.length > 0) {
        identityRetiredDisruptionIds.add(disruptionId)
      }

      // ADR-0028 kill-group split runs only over entries that passed the
      // continuity check above, and compares them only against OTHER
      // members that also passed it (identityDivergedExternalIds excluded
      // from persistedMembers) — an identity-diverging entry has already
      // been pulled into its own Disruption and must not be eligible to
      // "win" the group's survivor comparison (see the comment above).
      const identityDivergedExternalIds = new Set(
        identityDivergingEntries.map((e) => e.normalized.externalId),
      )
      const persistedMembers = (allMembersByDisruptionId.get(disruptionId) ?? []).filter(
        (m) => !identityDivergedExternalIds.has(m.externalId),
      )
      const freshKeyByExternalId = new Map(
        identityContinuingEntries.map((e) => [e.normalized.externalId, e.normalized.groupingKey]),
      )
      const decisions = resolveGroupSplitDecisions(persistedMembers, freshKeyByExternalId)
      const splitDecisions = new Map(decisions.map((d) => [d.externalId, d.type]))

      const survivingEntries = identityContinuingEntries.filter(
        (e) => splitDecisions.get(e.normalized.externalId) !== 'split',
      )
      const divergingEntries = identityContinuingEntries.filter(
        (e) => splitDecisions.get(e.normalized.externalId) === 'split',
      )

      if (survivingEntries.length > 0) {
        const aggregated = aggregateGroupEntries(survivingEntries, lineIdByName)
        // ADR-0037: one write per group from a deterministic representative
        // instead of one per member — members may differ in decoration only
        // (v2 grouping key), and per-member writes would flip the title and
        // version the group on every tick.
        const representative = pickGroupRepresentative(survivingEntries, snapshot ?? null)!
        const normalized = withAggregatedTimes(
          withAggregatedRelatedStops(representative.normalized, aggregated.relatedStops),
          aggregated.times,
        )
        const { outcome } = await upsertDisruptionContent(
          trx,
          disruptionId,
          null,
          normalized,
          aggregated.lineIds,
          params.importRunId,
        )
        if (outcome === 'changed') {
          changed++
        } else {
          unchanged++
        }
        // Counted per member as before: the representative's outcome, every
        // other member an unchanged resync of the same row.
        unchanged += survivingEntries.length - 1
        for (const entry of survivingEntries) {
          await recordMemberSighting(trx, disruptionId, entry, importObservedAt, params.importRunId)
          await persistMedia(trx, disruptionId, entry.media)
        }
        touchedDisruptionIds.add(disruptionId)
      }

      // Diverging members: re-clustered by their own grouping key (members
      // that no longer match the surviving group can still agree with each
      // other — e.g. two per-stop messages for the same, different, real
      // event) and each cluster becomes its own fresh Disruption, exactly
      // like a brand-new group would (see the "new entries" grouping branch
      // below) — never merged back into the row they just left.
      const divergingByKey = new Map<string, ImportEntry[]>()
      for (const entry of divergingEntries) {
        const key = entry.normalized.groupingKey
        const list = divergingByKey.get(key) ?? []
        list.push(entry)
        divergingByKey.set(key, list)
      }
      for (const clusterEntries of divergingByKey.values()) {
        if (clusterEntries.length === 0) continue
        const { disruptionId: newDisruptionId } = await insertSplitDisruption(trx, {
          entries: clusterEntries,
          lineIdByName,
          importRunId: params.importRunId,
          observedAt: importObservedAt,
        })
        created++
        touchedDisruptionIds.add(newDisruptionId)
      }
    }

    // --- identity-diverged entries: one new Disruption per cluster --------
    // Same clustering predicate as planGrouping/planConsolidation (grouping
    // key + chained start times), so the consolidation below finds nothing
    // left to merge among them. Deliberately never attached to an existing
    // Disruption: an entry must not land back in the row it just left
    // (ADR-0024). Agreeing with an unrelated active row is left to the
    // consolidation, as before.
    // Sources without grouping (news, elevators) keep the previous scope:
    // only entries leaving the same Disruption with the same key share one.
    const divergedByKey = new Map(
      identityDivergedPool.map((d) => [d.entry.normalized.externalId, d.entry]),
    )
    const divergedDecisions = params.applyGrouping
      ? planGrouping(
          [],
          identityDivergedPool.map(({ entry: e }) => ({
            key: e.normalized.externalId,
            groupingKey: e.normalized.groupingKey,
            startTimeSeconds: e.normalized.startTime
              ? Math.floor(e.normalized.startTime.getTime() / 1000)
              : 0,
          })),
        )
      : groupByDisruptionAndKey(identityDivergedPool)
    for (const decision of divergedDecisions) {
      const clusterEntries = decision.entryKeys
        .map((key) => divergedByKey.get(key))
        .filter((e): e is ImportEntry => e !== undefined)
      if (clusterEntries.length === 0) continue
      const { disruptionId: newDisruptionId } = await insertSplitDisruption(trx, {
        entries: clusterEntries,
        lineIdByName,
        importRunId: params.importRunId,
        observedAt: importObservedAt,
      })
      created++
      touchedDisruptionIds.add(newDisruptionId)
    }

    // --- new entries: grouping (if applicable), then insert ---------------
    const entryByExternalId = new Map(newEntries.map((e) => [e.normalized.externalId, e]))

    if (params.applyGrouping) {
      // Reuses the same pre-import snapshot captured above — grouping
      // candidates and the deletion-guard baseline must agree on what
      // "already active" meant at the start of this run.
      const existingGroupInputs: ExistingGroup[] = activeBeforeScope.map((g) => ({
        id: String(g.id),
        groupingKey: g.groupingKey,
        startTimeSeconds: g.startTime ? Math.floor(g.startTime.getTime() / 1000) : 0,
      }))
      const newEntryInputs: NewEntry[] = newEntries.map((e) => ({
        key: e.normalized.externalId,
        groupingKey: e.normalized.groupingKey,
        startTimeSeconds: e.normalized.startTime
          ? Math.floor(e.normalized.startTime.getTime() / 1000)
          : 0,
      }))
      const decisions = planGrouping(existingGroupInputs, newEntryInputs)

      for (const decision of decisions) {
        if (decision.type === 'attach') {
          // Same bigint-as-string hazard documented above for the known-
          // entries loop: existingGroupId is the same disruption id as a
          // string (see ExistingGroup.id above). Number(...) would create a
          // real JS number, which then fails the strict-equality check
          // against activeBeforeScope's string-typed id below — the
          // disruption would look "missing from the feed" despite being
          // attached to in this very run, and get wrongly terminated. Keep the original string value; only assert
          // the type upsertDisruptionContent/touchedDisruptionIds expect.
          const disruptionId = decision.existingGroupId as unknown as number

          const attachingEntries = decision.entryKeys
            .map((key) => entryByExternalId.get(key))
            .filter((e): e is ImportEntry => e !== undefined)
          // Includes this run's already-known entries for the same
          // disruption too (not just the newly attaching ones) — otherwise
          // this decision's own aggregation would be narrower than what
          // the known-entries loop above just computed for the same
          // disruptionId, and this call runs after it, so it would win and
          // silently undo that correct, fuller aggregation.
          const aggregated = aggregateGroupEntries(
            [
              ...(knownEntriesByDisruptionId.get(String(disruptionId))?.entries ?? []),
              ...attachingEntries,
            ],
            lineIdByName,
          )
          // ADR-0037: one write from a deterministic representative over
          // everything that belongs to this group this tick — see the
          // known-entries loop above.
          const current = await trx
            .selectFrom('disruptions')
            .select(['title', 'description'])
            .where('id', '=', disruptionId)
            .executeTakeFirst()
          const representative = pickGroupRepresentative(
            [
              ...(knownEntriesByDisruptionId.get(String(disruptionId))?.entries ?? []),
              ...attachingEntries,
            ],
            current ?? null,
          )
          if (representative !== undefined) {
            const normalized = withAggregatedTimes(
              withAggregatedRelatedStops(representative.normalized, aggregated.relatedStops),
              aggregated.times,
            )
            const { outcome } = await upsertDisruptionContent(
              trx,
              disruptionId,
              null,
              normalized,
              aggregated.lineIds,
              params.importRunId,
            )
            if (outcome === 'changed') {
              changed++
            } else {
              unchanged++
            }
            unchanged += attachingEntries.length - 1
          }
          for (const entry of attachingEntries) {
            await recordMemberSighting(
              trx,
              disruptionId,
              entry,
              importObservedAt,
              params.importRunId,
            )
            await persistMedia(trx, disruptionId, entry.media)
          }
          touchedDisruptionIds.add(disruptionId)
        } else {
          const groupEntries = decision.entryKeys
            .map((key) => entryByExternalId.get(key))
            .filter((e): e is ImportEntry => e !== undefined)
          const anchor = pickGroupRepresentative(groupEntries, null)
          if (!anchor) {
            continue
          }
          // See aggregateGroupEntries's doc: the anchor alone would
          // otherwise silently drop every other group member's lines
          // (grouping's key excludes line names, so a matched group can
          // genuinely span more than one line) and relatedStops.
          const aggregated = aggregateGroupEntries(groupEntries, lineIdByName)
          const anchorNormalized = withAggregatedTimes(
            withAggregatedRelatedStops(anchor.normalized, aggregated.relatedStops),
            aggregated.times,
          )
          const { disruptionId } = await upsertDisruptionContent(
            trx,
            null,
            {
              lineNames: anchor.normalized.relatedLineNames,
              title: anchor.normalized.title,
              startTimeSeconds: anchor.normalized.startTime
                ? Math.floor(anchor.normalized.startTime.getTime() / 1000)
                : null,
            },
            anchorNormalized,
            aggregated.lineIds,
            params.importRunId,
          )
          created++
          for (const entry of groupEntries) {
            await recordMemberSighting(
              trx,
              disruptionId,
              entry,
              importObservedAt,
              params.importRunId,
            )
            await persistMedia(trx, disruptionId, entry.media)
          }
          touchedDisruptionIds.add(disruptionId)
        }
      }
    } else {
      // News/elevator source: every new entry is its own atomic disruption
      // (see domain/grouping.ts's module doc and RawFeedBatch.applyGrouping).
      for (const entry of newEntries) {
        const lineIds = toLineIds(entry.normalized.relatedLineNames, lineIdByName)
        const { disruptionId } = await upsertDisruptionContent(
          trx,
          null,
          {
            lineNames: entry.normalized.relatedLineNames,
            title: entry.normalized.title,
            startTimeSeconds: entry.normalized.startTime
              ? Math.floor(entry.normalized.startTime.getTime() / 1000)
              : null,
          },
          entry.normalized,
          lineIds,
          params.importRunId,
        )
        created++
        await recordMemberSighting(trx, disruptionId, entry, importObservedAt, params.importRunId)
        await persistMedia(trx, disruptionId, entry.media)
        touchedDisruptionIds.add(disruptionId)
      }
    }

    // --- deletion-guarded termination -------------------------------------
    // Missing = active before this run AND not touched by it. Using the
    // pre-import snapshot here (not a fresh query) means newly-created
    // disruptions can never appear in this list — by construction, not by
    // coincidence.
    //
    // Missing entries fall into three buckets (domain/expected-expiry.ts):
    //  - identity-retired (ADR-0024): a confident, per-entry decision this
    //    very run made, not the "feed looks incomplete" ambiguity the guard
    //    exists for;
    //  - expected-expired: every current member's own effective end
    //    (domain/member-lifecycle.ts, persisted per member — never the
    //    aggregated group times) already passed, so leaving the feed is the
    //    regular end of the event — the case a catch-up import after a cron
    //    gap is full of;
    //  - guarded: everything else.
    // The first two are always terminated and are kept out of the guard's
    // ratio on BOTH sides: not counted as suspicious, and not left in the
    // denominator either. The denominator is the baseline the feed still
    // had to confirm (found + guarded), so a large batch of safe
    // terminations can neither make the guard block them nor dilute the
    // ratio and let a genuinely broken feed through (ADR-0022 Nachtrag 2026-09-27).
    //
    // Fixed order (ADR-0035):
    //  1. positive sightings were written in the loops above;
    //  2. the guard is judged on the PRE-TICK member state only — untouched
    //     disruptions' members were not written this tick, and no missing
    //     state of this tick exists yet, so it can never justify the very
    //     guard decision it depends on;
    //  3. identity-retired and expected-expired are terminated regardless;
    //  4. guard block → no negative presence change, nothing else ends;
    //  5. guard accept → presence of every unseen member of every active
    //     disruption in scope advances (present → pending → absent);
    //  6. a guarded-missing disruption ends only once none of its members
    //     is present any more (pending still counts) — POST-TICK state.
    const seenExternalIds = new Set(params.entries.map((e) => e.normalized.externalId))
    const untouchedIds = activeBeforeScope
      .map((d) => d.id)
      .filter((id) => !touchedDisruptionIds.has(id))
    const preTickMembers = await loadCurrentMembers(trx, untouchedIds)
    const terminationPlan = planMissingTermination({
      activeBefore: activeBeforeScope.map((d) => ({
        id: d.id,
        kind: d.kind,
        members: (preTickMembers.get(String(d.id)) ?? []).map((m) => m.state),
      })),
      touchedIds: touchedDisruptionIds,
      identityRetiredIds: identityRetiredDisruptionIds,
      observedAt: importObservedAt,
    })
    const { guardedMissingIds, guardEligibleBaselineCount } = terminationPlan

    let deletionGuardBlocked = false
    let deletionGuardMessage: string | null = null
    let deletionGuard: DeletionGuardSummary | null = null
    let terminated = 0
    let pendingMissing = 0

    const forcedTerminationIds = [
      ...terminationPlan.identityRetiredIds,
      ...terminationPlan.expectedExpiredIds,
    ]
    for (const id of forcedTerminationIds) {
      await terminateDisruption(trx, id, params.importRunId)
      terminated++
    }

    if (
      isDeletionSafe(guardEligibleBaselineCount, guardedMissingIds.length, {
        maxDeletedRatio: params.deletionGuardMaxRatio,
      })
    ) {
      // Every disruption of the scope still active at this point: the
      // pre-import baseline plus whatever this tick created, minus the
      // forced terminations above. Vanished groups advance too, not just
      // those a seen entry touched.
      const forced = new Set(forcedTerminationIds.map(String))
      const activeKeys = new Map<string, number>()
      for (const id of [...activeBeforeScope.map((d) => d.id), ...touchedDisruptionIds]) {
        if (!forced.has(String(id))) {
          activeKeys.set(String(id), id)
        }
      }
      const membersNow = await loadCurrentMembers(trx, [...activeKeys.values()])
      const stillPresentByKey = new Map<string, boolean>()
      for (const [key, members] of membersNow) {
        let anyPresent = false
        for (const member of members) {
          const seen = seenExternalIds.has(member.externalId)
          const next = seen
            ? null // written as a sighting above
            : planMemberPresence(member.state, false, true, importObservedAt)
          if (next !== null) {
            await writeMemberPresence(trx, member.referenceId, next)
          }
          const presentAfter = seen || (next ?? member.state ?? { isPresent: true }).isPresent
          anyPresent ||= presentAfter
        }
        stillPresentByKey.set(key, anyPresent)
      }

      for (const id of guardedMissingIds) {
        if (stillPresentByKey.get(String(id)) === true) {
          pendingMissing++
          continue
        }
        await terminateDisruption(trx, id, params.importRunId)
        terminated++
      }
    } else {
      deletionGuardBlocked = true
      deletionGuard = {
        activeBefore: activeBeforeScope.length,
        expectedExpired: terminationPlan.expectedExpiredIds.length,
        identityRetired: terminationPlan.identityRetiredIds.length,
        guardEligible: guardEligibleBaselineCount,
        unexpectedMissing: guardedMissingIds.length,
      }
      deletionGuardMessage = formatDisruptionDeletionGuardMessage(deletionGuard)
    }

    // --- fold duplicate rows that grouping structurally cannot fix -------
    // Only for grouped sources: news/elevator entries are each their own
    // atomic disruption by design (see the applyGrouping branch above and
    // providers/wiener-linien/mapping.ts's mapNewsFeed), so two of them
    // sharing a grouping key is expected, not a defect.
    //
    // Runs last, after termination, so it only ever sees the rows this
    // import actually left active — consolidating before termination could
    // merge a row that is about to be marked deleted anyway.
    let merged = 0
    if (params.applyGrouping) {
      const consolidation = await consolidateDuplicateDisruptions(trx, {
        providerId: params.providerId,
        categoryScope: params.categoryScope,
        maxDeletedRatio: params.deletionGuardMaxRatio,
      })
      merged = consolidation.merged
      if (consolidation.blocked && !deletionGuardBlocked) {
        deletionGuardBlocked = true
        deletionGuardMessage = consolidation.message
      }
    }

    // Nachtrag 2026-11-20 zu ADR-0040: a phase that has just ended (above)
    // goes into the phase that continues. Only concluded rows are removed,
    // so the deletion guard has nothing to protect here.
    let phasesMerged = 0
    if (params.applyGrouping && params.categoryScope === 'traffic') {
      const phases = await mergeIncidentPhases(trx, {
        providerId: params.providerId,
        newsCategoryIds: NEWS_SCOPE_CATEGORY_IDS,
        scope: { mode: 'import', observedAt: importObservedAt },
      })
      phasesMerged = phases.merged
    }

    // ADR-0047: messages of one event share an incident. After the phase
    // merge, so a phase folded away does not keep an incident alive.
    let incidentsAssigned = 0
    if (params.applyGrouping && params.categoryScope === 'traffic') {
      const incidents = await assignIncidents(trx, {
        providerId: params.providerId,
        newsCategoryIds: NEWS_SCOPE_CATEGORY_IDS,
        scope: { mode: 'import', observedAt: importObservedAt },
      })
      incidentsAssigned = incidents.reassigned
    }

    return {
      created,
      changed,
      unchanged,
      terminated,
      merged,
      phasesMerged,
      incidentsAssigned,
      expectedExpired: terminationPlan.expectedExpiredIds.length,
      pendingMissing,
      deletionGuardBlocked,
      deletionGuardMessage,
      deletionGuard,
    }
  })
}

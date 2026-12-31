// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * ADR-0040: related disruptions — a read-side display link between
 * disruptions that describe the same real-world situation in different
 * words or at different stops, e.g. on line 18 "Veranstaltung / Betrieb ab
 * Schlachthausgasse", "Fahrtbehinderung / Veranstaltung" and the line-wide
 * "18: Veranstaltung".
 *
 * Deliberately NOT a merge (ADR-0037): nothing is written, no history,
 * grouping, slug or feed changes. Two disruptions are related when ALL of:
 *
 *  1. same `kind` (an elevator outage never links to a service disruption);
 *  2. they share at least one line;
 *  3. both name a cause (event-cause.ts: title first, fine-grained, no
 *     umbrella families) and the causes intersect — no recognised cause, no
 *     link ("Züge halten" alone links nothing);
 *  4. their time windows overlap (relationWindow).
 *
 * Or, instead of 3 and 4: they are phases of one incident — same start time
 * (to the minute), same title, same lines (isSameIncidentPhase). `shared_causes`
 * is then empty unless the title happens to name a cause.
 *
 * `is_news` is no exclusion: a pre-announcement belongs to the event it
 * announces. The relation is symmetric and not transitive — every
 * disruption lists its direct neighbours only, there are no cluster ids.
 *
 * Pure functions — no DB access — see related-disruptions.test.ts.
 */

import type { DisruptionKind, DisruptionStatus } from '../../../platform/database/types.js'
import { eventLineSet, extractEventCauses } from './event-cause.js'
import type { EventCause } from './event-cause.js'

export const MAX_RELATED = 10

export interface RelationSubject {
  publicId: string
  title: string
  description: string
  kind: DisruptionKind
  isNews: boolean
  status: DisruptionStatus
  startTime: Date | null
  firstSeenAt: Date
  deletedAt: Date | null
  effectiveEndTime: Date | null
  lastSeenAt: Date | null
  lineNames: readonly string[]
  /**
   * A stop-display text (ADR-0044). Excluded from the phase rule: "Züge
   * halten" at two stops of one line is not one incident in two phases, and
   * those notices have their own event grouping (`stop_notice`).
   */
  isStopNotice?: boolean
}

export interface RelatedDisruption {
  publicId: string
  title: string
  kind: DisruptionKind
  isNews: boolean
  status: DisruptionStatus
  startTime: Date | null
  effectiveEndTime: Date | null
  sharedLines: string[]
  sharedCauses: EventCause[]
  /** How the link was made: a shared recognised cause, or phases of one incident. */
  relation: RelationType
  /** A stop-display text (ADR-0044) — lets the client group stop notices apart. */
  isStopNotice: boolean
  /**
   * How many word-identical related disruptions this entry stands for
   * (same title, description and lines) — 1 when it is unique. The entry
   * itself is the most relevant of them (active first, then newest).
   */
  repeatCount: number
}

export type RelationType = 'shared_cause' | 'incident_phase'

/**
 * The period a disruption was (or is) relevant, in epoch ms:
 *  - from: `start_time`, else `first_seen_at`;
 *  - to: `deleted_at` for a concluded one; open (Infinity) while there is no
 *    known effective end; otherwise the later of the effective end and the
 *    last sighting (a disruption still reported after its announced end has
 *    not ended — the same reading as lifecycle-sql.ts).
 *
 * The SQL candidate query uses a coarser superset of this window (open
 * unless concluded), so this is the deciding definition.
 */
export function relationWindow(
  subject: Pick<
    RelationSubject,
    'startTime' | 'firstSeenAt' | 'status' | 'deletedAt' | 'effectiveEndTime' | 'lastSeenAt'
  >,
): { from: number; to: number } {
  const from = (subject.startTime ?? subject.firstSeenAt).getTime()
  if (subject.status === 'deleted' && subject.deletedAt !== null) {
    return { from, to: subject.deletedAt.getTime() }
  }
  if (subject.effectiveEndTime === null) return { from, to: Number.POSITIVE_INFINITY }
  const end = subject.effectiveEndTime.getTime()
  const lastSeen = subject.lastSeenAt?.getTime() ?? end
  return { from, to: Math.max(end, lastSeen) }
}

function byLineName(a: string, b: string): number {
  return a.localeCompare(b, 'de', { numeric: true })
}

/**
 * Whether `a` and `b` are phases of one incident. Wiener Linien issues a new
 * message for every phase ("Fahrtbehinderung in Richtung …", then "Nach
 * einer Fahrtbehinderung kommt es zu unterschiedlichen Intervallen") and
 * keeps the incident's start time, title and lines across them. In three
 * days of the live feed (2026-11-13 to -15) there were 45 such pairs; 41
 * were already linked through a shared cause.
 *
 * The remaining ones are incidents whose title names no recognised cause
 * ("U4: Betriebsstörung", "46: Schadhafter PKW", "74A: Ampelstörung"). This
 * rule links them without widening the cause list, which also decides event
 * identity in the import (ADR-0037).
 */
export function isSameIncidentPhase(
  a: Pick<RelationSubject, 'title' | 'startTime' | 'lineNames' | 'isStopNotice'>,
  b: Pick<RelationSubject, 'title' | 'startTime' | 'lineNames' | 'isStopNotice'>,
): boolean {
  if (a.isStopNotice || b.isStopNotice) return false
  if (a.startTime === null || b.startTime === null) return false
  const minute = (date: Date) => Math.floor(date.getTime() / 60_000)
  if (minute(a.startTime) !== minute(b.startTime)) return false
  if (a.title.trim() !== b.title.trim()) return false
  const aLines = eventLineSet(a.lineNames)
  const bLines = eventLineSet(b.lineNames)
  return aLines.size > 0 && aLines.size === bLines.size && [...aLines].every((l) => bLines.has(l))
}

/** Why `a` and `b` are related, or `null` when they are not. */
export function relate(
  a: RelationSubject,
  b: RelationSubject,
): { sharedLines: string[]; sharedCauses: EventCause[]; relation: RelationType } | null {
  if (a.publicId === b.publicId || a.kind !== b.kind) return null

  const bLines = eventLineSet(b.lineNames)
  const sharedLines = [...eventLineSet(a.lineNames)].filter((line) => bLines.has(line))
  if (sharedLines.length === 0) return null

  const bCauses = extractEventCauses(b).causes
  const sharedCauses = [...extractEventCauses(a).causes].filter((cause) => bCauses.has(cause))
  // Phases of one incident need no recognised cause and no window check:
  // equal start, title and lines are the stronger evidence, and a phase
  // that follows the previous one by definition lies in its window.
  if (isSameIncidentPhase(a, b)) {
    return {
      sharedLines: sharedLines.sort(byLineName),
      sharedCauses: sharedCauses.sort(),
      relation: 'incident_phase',
    }
  }
  if (sharedCauses.length === 0) return null

  const aWindow = relationWindow(a)
  const bWindow = relationWindow(b)
  if (aWindow.from > bWindow.to || bWindow.from > aWindow.to) return null

  return {
    sharedLines: sharedLines.sort(byLineName),
    sharedCauses: sharedCauses.sort(),
    relation: 'shared_cause',
  }
}

/**
 * Display order (Nachtrag 2026-11 zu ADR-0040): active before concluded, then
 * newest start first (no start last), then id — the reader looks for what is
 * going on now, not for the oldest entry of a long-running construction site.
 */
function byRelevance(
  x: Pick<RelatedDisruption, 'status' | 'startTime' | 'publicId'>,
  y: Pick<RelatedDisruption, 'status' | 'startTime' | 'publicId'>,
): number {
  const active = (r: { status: DisruptionStatus }) => (r.status === 'active' ? 0 : 1)
  const start = (r: { startTime: Date | null }) =>
    r.startTime?.getTime() ?? Number.NEGATIVE_INFINITY
  return active(x) - active(y) || start(y) - start(x) || x.publicId.localeCompare(y.publicId)
}

/** Word-identical: same title, same description and same line set (whitespace at the ends ignored). */
function wordIdenticalKey(candidate: RelationSubject): string {
  return JSON.stringify([
    candidate.title.trim(),
    candidate.description.trim(),
    [...eventLineSet(candidate.lineNames)].sort(),
  ])
}

/**
 * The related disruptions of `subject` among `candidates`, at most
 * MAX_RELATED. Word-identical candidates (e.g. a construction stop notice
 * re-issued daily before the import resumed such follow-ups) collapse into
 * their most relevant entry with `repeatCount`, before the cut, so a run of
 * repeats cannot push everything else out.
 */
export function findRelated(
  subject: RelationSubject,
  candidates: readonly RelationSubject[],
): RelatedDisruption[] {
  const byKey = new Map<string, RelatedDisruption[]>()
  for (const candidate of candidates) {
    const reason = relate(subject, candidate)
    if (reason === null) continue
    const key = wordIdenticalKey(candidate)
    const list = byKey.get(key) ?? []
    list.push({
      publicId: candidate.publicId,
      title: candidate.title,
      kind: candidate.kind,
      isNews: candidate.isNews,
      status: candidate.status,
      startTime: candidate.startTime,
      effectiveEndTime: candidate.effectiveEndTime,
      isStopNotice: candidate.isStopNotice === true,
      repeatCount: 1,
      ...reason,
    })
    byKey.set(key, list)
  }
  const collapsed = [...byKey.values()].map((group) => {
    const [first] = group.sort(byRelevance)
    return { ...first!, repeatCount: group.length }
  })
  return collapsed.sort(byRelevance).slice(0, MAX_RELATED)
}

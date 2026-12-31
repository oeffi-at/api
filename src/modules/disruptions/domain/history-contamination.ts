// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * ADR-0037: finds where an already-persisted version history switched from
 * one real event to another — the historical counterpart of the live
 * continuity check (external-id-continuity.ts), for Disruptions that were
 * contaminated before that check existed.
 *
 * Walks the versions in order and compares each one's causes (event-cause.ts,
 * title first, description only as fallback) with the causes of the last
 * version that named any. The first version whose causes are disjoint from
 * them starts a new segment. Versions without a recognisable cause stay in
 * the current segment — no evidence, no cut.
 *
 * One cut per run (`cut`): a repair keeps everything up to it and moves the
 * rest into a new Disruption, which is then scanned again. All segments are
 * still returned so the report can show the whole picture, including
 * `alternating` histories (a cause returns after another one) — typical for
 * a group whose members wrote different texts in turn, which needs a human
 * look rather than a chain of automatic cuts.
 *
 * Only disruption_versions is used: it has no category and no line snapshot
 * (migration 20260816130000), so causes are the only signal here.
 *
 * Pure function — no DB access — see history-contamination.test.ts.
 */

import { extractEventCauses } from './event-cause.js'
import type { EventCause } from './event-cause.js'

export interface HistoryVersion {
  versionNo: number
  title: string
  description: string
  validFrom: Date
  importRunId: number | null
}

export interface HistorySegment {
  fromVersion: number
  toVersion: number
  causes: EventCause[]
}

export interface HistoryCut {
  keepThroughVersion: number
  firstForeignVersion: number
  /** `valid_from` of the first foreign version — the tick that first wrote the other event. */
  divergedAt: Date
  divergedImportRunId: number | null
}

export interface HistorySplitPlan {
  cut: HistoryCut | null
  segments: HistorySegment[]
  /** A cause set that ended one segment shows up again in a later one. */
  alternating: boolean
}

function intersects(a: ReadonlySet<EventCause>, b: ReadonlySet<EventCause>): boolean {
  for (const item of a) if (b.has(item)) return true
  return false
}

export function planHistorySplit(versions: readonly HistoryVersion[]): HistorySplitPlan {
  const ordered = [...versions].sort((a, b) => a.versionNo - b.versionNo)
  const segments: Array<HistorySegment & { causeSet: Set<EventCause> }> = []
  let lastKnown: ReadonlySet<EventCause> | null = null

  for (const version of ordered) {
    const causes = extractEventCauses(version).causes
    const current = segments.at(-1)
    const startsNewSegment =
      current !== undefined &&
      causes.size > 0 &&
      lastKnown !== null &&
      !intersects(lastKnown, causes)

    if (current === undefined || startsNewSegment) {
      segments.push({
        fromVersion: version.versionNo,
        toVersion: version.versionNo,
        causes: [],
        causeSet: new Set(causes),
      })
    } else {
      current.toVersion = version.versionNo
      for (const cause of causes) current.causeSet.add(cause)
    }
    if (causes.size > 0) lastKnown = causes
  }

  const result = segments.map(({ causeSet, ...segment }) => ({
    ...segment,
    causes: [...causeSet].sort(),
  }))

  const second = segments[1]
  const firstForeign = second
    ? ordered.find((version) => version.versionNo === second.fromVersion)
    : undefined
  const cut: HistoryCut | null =
    second && firstForeign
      ? {
          keepThroughVersion: segments[0]!.toVersion,
          firstForeignVersion: second.fromVersion,
          divergedAt: firstForeign.validFrom,
          divergedImportRunId: firstForeign.importRunId,
        }
      : null

  const alternating = segments.some((segment, index) =>
    segments
      .slice(index + 2)
      .some((later) => later.causeSet.size > 0 && intersects(segment.causeSet, later.causeSet)),
  )

  return { cut, segments: result, alternating }
}

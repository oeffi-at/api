// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Nachtrag 2026-11-20 zu ADR-0040: phases of one incident become one
 * Disruption.
 *
 * Wiener Linien issue a new message for every phase of an incident
 * ("Fahrtbehinderung in Richtung …", then "Nach einer Fahrtbehinderung kommt
 * es zu unterschiedlichen Intervallen") under a new name, keeping title,
 * start time and lines. The texts differ, so the grouping key differs and the
 * import creates one Disruption per phase — two pages with the same title
 * whose slugs differ only by "-2". `related` already links them
 * (`incident_phase`); this plan folds them together once a phase has ended.
 *
 * Rule: acute Disruptions (kind `disruption`) that are phases of each other
 * (isSameIncidentPhase — same title, start minute and line set, no stop
 * notice; an equivalence, so they form clusters) are folded into one
 * survivor:
 *  - exactly one phase active: that one. It carries the current text, its
 *    live references and its translations;
 *  - no phase active: the phase that ended last, the one the incident ended
 *    with;
 *  - several phases active: nothing yet — which text is current is not
 *    decidable, and the next tick after one of them ends settles it.
 * The other phases contribute their history and their slugs (301).
 *
 * Pure function — no DB access — see incident-phase-merge.test.ts.
 */

import { eventLineSet } from './event-cause.js'
import { isSameIncidentPhase } from './related-disruptions.js'

export interface IncidentPhaseCandidate {
  id: number
  publicId: string
  kind: string
  status: 'active' | 'deleted'
  title: string
  startTime: Date | null
  lineNames: readonly string[]
  isStopNotice: boolean
  firstSeenAt: Date
  /** When it ended; `null` while active. */
  deletedAt: Date | null
}

export interface IncidentPhaseMerge<T extends IncidentPhaseCandidate = IncidentPhaseCandidate> {
  survivor: T
  /** The other phases in the order they ran (see byPhaseOrder). */
  folded: T[]
}

const NOT_ENDED = Number.POSITIVE_INFINITY

/**
 * The order the phases ran in: first seen, then ended (still active last),
 * then id. WL often publishes two phases in the same tick (Linie 12,
 * 20.11.2026: both at 17:20); the one that ended first came first.
 */
function byPhaseOrder(a: IncidentPhaseCandidate, b: IncidentPhaseCandidate): number {
  return (
    a.firstSeenAt.getTime() - b.firstSeenAt.getTime() ||
    (a.deletedAt?.getTime() ?? NOT_ENDED) - (b.deletedAt?.getTime() ?? NOT_ENDED) ||
    a.id - b.id
  )
}

/** The phase the incident ended with: the one that ended last. */
function byEnd(a: IncidentPhaseCandidate, b: IncidentPhaseCandidate): number {
  return (
    (a.deletedAt?.getTime() ?? NOT_ENDED) - (b.deletedAt?.getTime() ?? NOT_ENDED) ||
    byPhaseOrder(a, b)
  )
}

function phaseKey(c: IncidentPhaseCandidate): string | null {
  // Acute incidents only: the phase pattern is theirs. Two construction
  // notices with the same title and start can describe different sections
  // that end at different times; `related` keeps linking those.
  if (c.kind !== 'disruption' || c.isStopNotice || c.startTime === null) return null
  const lines = [...eventLineSet(c.lineNames)].sort()
  if (lines.length === 0) return null
  const minute = Math.floor(c.startTime.getTime() / 60_000)
  return JSON.stringify([c.kind, c.title.trim(), minute, lines])
}

export function planIncidentPhaseMerges<T extends IncidentPhaseCandidate>(
  candidates: readonly T[],
): IncidentPhaseMerge<T>[] {
  const clusters = new Map<string, T[]>()
  for (const candidate of candidates) {
    const key = phaseKey(candidate)
    if (key === null) continue
    const list = clusters.get(key) ?? []
    list.push(candidate)
    clusters.set(key, list)
  }

  const merges: IncidentPhaseMerge<T>[] = []
  for (const cluster of clusters.values()) {
    if (cluster.length < 2) continue
    const ordered = [...cluster].sort(byPhaseOrder)
    const active = ordered.filter((c) => c.status === 'active')
    if (active.length > 1) continue
    const survivor = active[0] ?? [...cluster].sort(byEnd)[cluster.length - 1]!
    // The key mirrors isSameIncidentPhase; checking it again keeps the two
    // from drifting apart unnoticed.
    const folded = ordered.filter(
      (c) => c !== survivor && c.kind === survivor.kind && isSameIncidentPhase(c, survivor),
    )
    if (folded.length > 0) merges.push({ survivor, folded })
  }
  return merges.sort((a, b) => a.survivor.id - b.survivor.id)
}

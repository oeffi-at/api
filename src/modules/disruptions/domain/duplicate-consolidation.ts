// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { extractEventCauses } from './event-cause.js'
import { DEFAULT_GROUPING_WINDOW_SECONDS } from './grouping.js'

/**
 * Finds already-persisted Disruptions that describe the same real-world
 * event and should be folded into one — the counterpart to grouping.ts's
 * planGrouping, which only ever clusters *new* feed entries.
 *
 * Why this exists (see docs/adr/0015-duplicate-consolidation.md): Wiener
 * Linien emits one feed entry per affected stop for a single event
 * ("R1718-399", "R1717-399", … — same event 399, different stops). Each
 * carries its own external id, so after the first import every one of them
 * owns an ExternalReference pointing at its own Disruption. On every later
 * tick they are therefore matched as *known* entries and updated
 * individually — planGrouping never sees them again, and the split becomes
 * permanent. Legacy had an equivalent repair step ("kill group" in
 * merge_traffic_infos.php step 1, re-hashing already-persisted rows) that
 * the rebuild deliberately did not port; this is that step, reintroduced
 * on purpose.
 *
 * The clustering predicate is deliberately *identical* to planGrouping's
 * so the two can never disagree about what "the same event" means: same
 * grouping key (category + WL priority/owner + title + description, see
 * content-hash.ts's computeGroupingKey) and start times chained within
 * DEFAULT_GROUPING_WINDOW_SECONDS of each other — the same chaining rule
 * planGrouping applies to a run of pending entries, not pairwise-to-first.
 *
 * Pure function — no DB access — see duplicate-consolidation.test.ts.
 */

export interface ConsolidationCandidate {
  /** Ascending id is what makes the oldest row canonical — see below. */
  id: number
  publicId: string
  groupingKey: string
  /** Unix seconds; null start times collapse to 0, exactly as planGrouping treats them. */
  startTimeSeconds: number | null
  confirmationCount: number
  /**
   * Stop notices only (Nachtrag 2026-12-02 zu ADR-0015): the row's sorted
   * line set as a key. `null`/absent for every other row and for a stop
   * notice without a line — the time-window rule alone then applies.
   */
  stopNoticeLineKey?: string | null
  /** Unix seconds of the row's announced end; `null`/absent = unknown, the rule then does not apply. */
  endTimeSeconds?: number | null
}

export interface ConsolidationCluster {
  canonical: ConsolidationCandidate
  duplicates: ConsolidationCandidate[]
}

/**
 * Two active stop notices with the same text (grouping key) and the same
 * lines whose announced windows overlap are one display text, however far
 * apart their start times lie (Nachtrag 2026-12-02 zu ADR-0015). Both
 * windows must be known (start and end). On
 * 2026-12-02 Wiener Linien re-issued "Busse halten / Hoßplatz 11" (26E) at
 * 14:46 under a new event id at the same stops (R2380-626 next to
 * R2380-627, which ran until midnight). The new slots were new entries, the
 * existing row had started at 00:00, so neither planGrouping nor the
 * 30-minute chain joined them, and the old row's history ended there.
 */
/**
 * Whether a stop notice text may take part in sameRunningStopNotice: it
 * names no cause, or only construction ("Busse halten / Hoßplatz 11",
 * "Gleisbauarbeiten / Kein Betrieb"). A replay over two months of the prod
 * data (2026-10-01 to 2026-12-03) found 41 extra merges, all of them acute
 * texts ("Fahrtbehinderung / Falschparker", "… wegen Rettungseinsatz") on
 * the same line an hour or more apart. Some of those were one incident on
 * more displays, others a second incident with the same wording. An acute
 * incident must stay a fresh row, so acute texts keep the time-window chain.
 */
export function isLongRunningNoticeText(content: { title: string; description: string }): boolean {
  return [...extractEventCauses(content).causes].every((cause) => cause === 'construction')
}

function sameRunningStopNotice(a: ConsolidationCandidate, b: ConsolidationCandidate): boolean {
  if (!a.stopNoticeLineKey || a.stopNoticeLineKey !== b.stopNoticeLineKey) return false
  // Both windows must be announced: without an end there is no evidence
  // that the two run at the same time, only that neither has ended yet.
  if (a.startTimeSeconds == null || b.startTimeSeconds == null) return false
  if (a.endTimeSeconds == null || b.endTimeSeconds == null) return false
  return a.startTimeSeconds <= b.endTimeSeconds && b.startTimeSeconds <= a.endTimeSeconds
}

/**
 * @param candidates active, in-scope disruptions. Order is irrelevant — the
 *        function sorts internally so the caller cannot accidentally change
 *        which row becomes canonical.
 * @returns one entry per cluster that actually has something to merge
 *          (clusters of size 1 are omitted).
 */
export function planConsolidation(
  candidates: ConsolidationCandidate[],
  windowSeconds = DEFAULT_GROUPING_WINDOW_SECONDS,
): ConsolidationCluster[] {
  const byKey = new Map<string, ConsolidationCandidate[]>()
  for (const candidate of candidates) {
    const list = byKey.get(candidate.groupingKey) ?? []
    list.push(candidate)
    byKey.set(candidate.groupingKey, list)
  }

  const clusters: ConsolidationCluster[] = []

  for (const group of byKey.values()) {
    if (group.length < 2) {
      continue
    }

    // Ascending start time so the chaining below is meaningful; id as a
    // stable tie-breaker so equal-timed rows always chain in the same
    // order across runs.
    const sorted = [...group].sort(
      (a, b) => (a.startTimeSeconds ?? 0) - (b.startTimeSeconds ?? 0) || a.id - b.id,
    )

    const parent = sorted.map((_, i) => i)
    const find = (i: number): number => {
      while (parent[i] !== i) {
        parent[i] = parent[parent[i]!]!
        i = parent[i]!
      }
      return i
    }
    const union = (i: number, j: number): void => {
      const a = find(i)
      const b = find(j)
      if (a !== b) parent[Math.max(a, b)] = Math.min(a, b)
    }

    for (let i = 1; i < sorted.length; i++) {
      // The planGrouping chain: each row within the window of the previous one.
      if (
        (sorted[i]!.startTimeSeconds ?? 0) - (sorted[i - 1]!.startTimeSeconds ?? 0) <=
        windowSeconds
      ) {
        union(i, i - 1)
      }
    }
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        if (sameRunningStopNotice(sorted[i]!, sorted[j]!)) union(i, j)
      }
    }

    const components = new Map<number, ConsolidationCandidate[]>()
    sorted.forEach((candidate, i) => {
      const root = find(i)
      components.set(root, [...(components.get(root) ?? []), candidate])
    })

    for (const component of components.values()) {
      if (component.length < 2) continue
      // Oldest id is canonical: it is the row whose slug has existed
      // longest and is most likely to be the one already indexed/shared,
      // and it mirrors planGrouping's "first matching group wins"
      // iteration order rather than inventing a second convention.
      const [canonical, ...duplicates] = [...component].sort((a, b) => a.id - b.id)
      clusters.push({ canonical: canonical!, duplicates })
    }
  }

  // Deterministic output order, independent of the map's insertion order.
  return clusters.sort((a, b) => a.canonical.id - b.canonical.id)
}

/** Total number of rows that would be removed — the input the deletion guard needs. */
export function countDuplicates(clusters: ConsolidationCluster[]): number {
  return clusters.reduce((sum, cluster) => sum + cluster.duplicates.length, 0)
}

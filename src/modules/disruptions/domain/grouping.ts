// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Groups Wiener Linien feed entries that describe the same real-world event
 * into a single Disruption. Port of the two-step algorithm in
 * scripts/merge_traffic_infos.php: two
 * entries are assumed to describe the same event if (1) their grouping key
 * (see content-hash.ts's computeGroupingKey) matches and (2) their start
 * times are within DEFAULT_GROUPING_WINDOW_SECONDS of each other.
 *
 * Adapted for the canonical model (docs/ARCHITECTURE.md §2): legacy stores
 * group membership via a separately mutable `group` foreign key and detects
 * divergence after the fact by re-hashing already-persisted rows ("kill
 * group" in merge_traffic_infos.php step 1). The canonical model instead
 * makes a Disruption itself the atomic group — membership is expressed as
 * append-only ExternalReference rows, and content divergence within a
 * group surfaces as a content-hash mismatch that triggers a new
 * DisruptionVersion (see content-hash.ts's computeContentHash / the
 * modules/disruptions repository), not as a separate "ungroup" step.
 *
 * NOTE (ADR-0015, supersedes the original decision recorded here): this
 * function still only ever clusters entries that are *new* to the system.
 * That leaves one gap it cannot close by itself — rows that were already
 * persisted separately before any grouping decision applied to them (e.g.
 * migrated legacy rows that legacy itself never grouped) keep their own
 * ExternalReference, are matched as "known" on every later tick, and are
 * therefore never reconsidered here. The repair step for exactly that case
 * lives in duplicate-consolidation.ts and deliberately reuses the same
 * clustering predicate as below, so the two can never disagree about what
 * "the same event" means.
 *
 * NOTE (ADR-0028): the "kill group" half of legacy's step — dissolving a
 * group whose members have since drifted apart — has since been ported too
 * (see group-split.ts's planGroupSplit, run per-tick from
 * disruptions-repository.ts's known-entries loop, not here). The sentence
 * this note used to end on ("There is deliberately no direct analog to
 * that legacy step here") no longer holds for that half.
 *
 * Pure function — no DB access — see grouping.test.ts.
 */

export const DEFAULT_GROUPING_WINDOW_SECONDS = 1800

export interface ExistingGroup {
  /** Opaque identifier for an already-persisted Disruption. */
  id: string
  groupingKey: string
  /** Representative start time of the existing Disruption, unix seconds. */
  startTimeSeconds: number
}

export interface NewEntry {
  /** Opaque identifier for a not-yet-persisted feed entry (its external id). */
  key: string
  groupingKey: string
  startTimeSeconds: number
}

export type GroupingDecision =
  | { type: 'attach'; existingGroupId: string; entryKeys: string[] }
  | { type: 'new-group'; entryKeys: string[] }

/**
 * @param existingGroups already-persisted disruptions to consider for
 *        attachment, in a stable, meaningful order (e.g. ascending id) —
 *        the first matching group within the time window wins, mirroring
 *        legacy's iteration order over its associative hash map.
 * @param newEntries feed entries with no matching ExternalReference in this
 *        import run (i.e. genuinely new to the system).
 */
export function planGrouping(
  existingGroups: ExistingGroup[],
  newEntries: NewEntry[],
  windowSeconds = DEFAULT_GROUPING_WINDOW_SECONDS,
): GroupingDecision[] {
  const sortedEntries = [...newEntries].sort((a, b) => a.startTimeSeconds - b.startTimeSeconds)

  const attachments = new Map<string, string[]>()
  const pendingByKey = new Map<string, NewEntry[]>()

  for (const entry of sortedEntries) {
    const match = existingGroups.find(
      (group) =>
        group.groupingKey === entry.groupingKey &&
        Math.abs(group.startTimeSeconds - entry.startTimeSeconds) < windowSeconds,
    )

    if (match) {
      const keys = attachments.get(match.id) ?? []
      keys.push(entry.key)
      attachments.set(match.id, keys)
      continue
    }

    const pending = pendingByKey.get(entry.groupingKey) ?? []
    pending.push(entry)
    pendingByKey.set(entry.groupingKey, pending)
  }

  const decisions: GroupingDecision[] = []

  for (const [existingGroupId, entryKeys] of attachments) {
    decisions.push({ type: 'attach', existingGroupId, entryKeys })
  }

  for (const pending of pendingByKey.values()) {
    // pending is already in ascending start-time order (inherited from
    // sortedEntries above) — split into runs where each entry is within
    // windowSeconds of the *previous* entry in the same run (chaining, not
    // pairwise-to-first — mirrors legacy step 5 exactly).
    let chain: NewEntry[] = []
    for (const entry of pending) {
      const previous = chain[chain.length - 1]
      if (previous && entry.startTimeSeconds - previous.startTimeSeconds > windowSeconds) {
        decisions.push({ type: 'new-group', entryKeys: chain.map((e) => e.key) })
        chain = []
      }
      chain.push(entry)
    }
    if (chain.length > 0) {
      decisions.push({ type: 'new-group', entryKeys: chain.map((e) => e.key) })
    }
  }

  return decisions
}

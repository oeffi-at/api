// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Dedupes a disruption's update-history entries: entries with the same
 * description within DEDUP_WINDOW_SECONDS of each other collapse into one —
 * port of `DisruptionRepository::enrichWithUpdates`'s dedup rule. In legacy this handles multiple grouped
 * `traffic_info` rows receiving the identical description change at
 * (almost) the same moment; the canonical model's DisruptionVersion table
 * doesn't have that specific multi-row-per-group cause, but the same
 * defensive dedup is kept for GET /v1/disruptions/{id}'s `updates[]`.
 *
 * This is a read-time backstop only, not the fix for version churn itself
 * (see disruptions-repository.ts's aggregateGroupTimes/withAggregatedTimes,
 * which stop the spurious disruption_versions rows from being written in
 * the first place) — it just keeps any churn that still slips through (or
 * was already written before that fix) from showing up twice in
 * `updates[]`. The window must be *larger* than the gap it needs to
 * collapse, not smaller: the frequent import runs every ~300s, so two versions from consecutive ticks are
 * ~300s apart, and a window below that (an earlier version of this
 * constant used 240s) never collapses them at all — confirmed against a
 * live example where duplicate entries
 * repeat at exactly 5-minute intervals. 330s sits just above one real tick
 * interval (a small margin for scheduling jitter) while staying well under
 * two full cycles (600s), so two genuinely distinct updates a full cycle
 * apart don't get wrongly merged just because they happen to share the
 * same description text.
 *
 * Compares each entry only to the immediately preceding one in sorted
 * order (a "chain" merge), not to every previously-kept entry: chaining
 * lets an arbitrarily long run of same-text, ~300s-apart ticks collapse
 * down to its first entry (each link in the chain is one ~300s gap, always
 * under the window, regardless of how many links came before), where
 * comparing against *all* kept entries would only ever thin such a run to
 * every other tick — the gap from a survivor to the next candidate doubles
 * every time one is dropped, eventually exceeding the window. Comparing to
 * the adjacent source entry (kept or not) also correctly preserves a
 * genuine A -> B -> A sequence: the second A is compared to B, not to the
 * first A, so a real change and a real revert are never wrongly collapsed
 * into each other just because the two A's happen to fall inside the
 * window.
 *
 * Pure function — see updates-dedup.test.ts.
 */

export interface UpdateEntry {
  timestampSeconds: number
  description: string
}

const DEDUP_WINDOW_SECONDS = 330

/** Generic only so callers can carry their own per-entry data through (e.g. the version id); only the two UpdateEntry fields are compared. */
export function dedupeUpdates<T extends UpdateEntry>(updates: T[]): T[] {
  const sorted = [...updates].sort((a, b) => a.timestampSeconds - b.timestampSeconds)

  return sorted.filter((update, index) => {
    const previous = sorted[index - 1]
    const isDuplicate =
      previous !== undefined &&
      previous.description === update.description &&
      Math.abs(previous.timestampSeconds - update.timestampSeconds) < DEDUP_WINDOW_SECONDS
    return !isDuplicate
  })
}

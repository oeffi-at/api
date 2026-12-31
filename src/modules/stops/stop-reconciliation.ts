// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { RawStopEntry } from '../shared/static-transit-data-provider.js'
import type { ActiveStopSnapshotRow } from './stops-repository.js'

/**
 * Pure matching layer for the static stop import (Phase 5, module 3 — see
 * docs/adr/0011-static-data-scope-and-map-endpoint.md and its three
 * Nachtraege). Deliberately database-free so the identity rules below are
 * unit-testable on their own; jobs/run-static-data-import.ts owns the
 * writes that carry the resulting plan out.
 *
 * Why a whole-batch plan rather than a decision per incoming stop: WFS
 * `OBJECTID`s are renumbered on every upstream dataset reload (the
 * 2026-09-01 incident, ADR-0011's first Nachtrag). The observed shift was
 * ~+161.355, which is smaller than the spread of the ids themselves, so a
 * freshly issued id can collide with an id some *other* stop held before
 * the reload. Deciding stop-by-stop, an `external_id` hit then wins over
 * the coordinate — moving an existing row onto a different physical stop's
 * coordinates, and (since `stops.external_id` is UNIQUE) potentially
 * aborting the whole import on a unique violation. Matching the entire
 * batch against one immutable pre-import snapshot first, in four ordered
 * passes, removes both failure modes.
 *
 * A third live-data finding (2026-09-06, ADR-0011's third Nachtrag):
 * pass 2 originally required a coordinate to be globally unique among
 * active rows before using it to re-identify a renumbered stop. A full
 * re-fetch of the live `OEFFHALTESTOGD` feed (10407 features, complete)
 * found that requirement excludes 44.7% of the whole dataset — 4652
 * stops sit on one of 1309 coordinates shared by more than one feature,
 * always because one physical stop emits several WFS point features (one
 * per served-line grouping), never a coincidental collision between two
 * different stops. See `reconciliationKey()` below for the fix.
 */

export type StopMatchKind = 'exact' | 'coordinate' | 'external-id' | 'new'

export interface StopPlanEntry {
  incoming: RawStopEntry
  /** The existing `stops.id` this incoming stop resolves to, or `null` to insert. */
  rowId: number | null
  match: StopMatchKind
}

export interface StopImportPlan {
  /** One entry per (de-duplicated) incoming stop, in source order. */
  entries: StopPlanEntry[]
  /** Snapshot rows no incoming stop claimed — the deletion guard's candidates. */
  missingRowIds: number[]
  /**
   * `external_id`s that must be released before the matched updates run: a
   * matched row is taking one of these over from whichever row holds it
   * today. Whoever holds one is by definition not entitled to keep it (an
   * `external_id` is assigned to at most one row in the plan), so the
   * caller can free them wholesale.
   */
  vacateExternalIds: string[]
  /** `external_id`s the incoming batch lists more than once — kept once, the rest skipped. */
  duplicateExternalIds: string[]
  /** Counts only — logged on every run so a guard block can be diagnosed afterwards. */
  stats: StopReconciliationStats
}

/**
 * How one import resolved: whether the upstream feed really shrank, whether
 * `OBJECTID`s were reissued (many `coordinate` matches), whether stops moved
 * or were renamed (`external-id`), or whether reconciliation itself failed
 * to pair rows (many `new` alongside many `missing` at similar
 * `activeBefore`/`incoming` sizes).
 */
export interface StopReconciliationStats {
  activeBefore: number
  /** Raw incoming features, before duplicate `external_id`s are dropped. */
  incoming: number
  exact: number
  coordinate: number
  externalId: number
  new: number
  missing: number
  duplicateExternalIds: number
}

/** Rounds to 6 decimal places (~11cm at Vienna's latitude) — the reconciliation-matching precision, same rounding `ST_AsGeoJSON(geom, 6)` applies on the read side (ADR-0011 §3). */
function coordKey(lat: number, lon: number): string {
  const round6 = (n: number): number => Math.round(n * 1e6) / 1e6
  return `${round6(lat)}:${round6(lon)}`
}

/**
 * Matching key for the *ambiguous* half of pass 2: rounded coordinate
 * *plus* name, used only for a coordinate shared by more than one active
 * row (see `byCoord`/`byReconciliationKey` in `planStopReconciliation`).
 * A live re-fetch of the full `OEFFHALTESTOGD` feed on 2026-09-06 (10407
 * features, complete — `numberMatched === numberReturned === 10407`)
 * found only 7064 distinct rounded coordinates: 1309 of them are shared
 * by more than one feature, 4652 features total (44.7% of the whole
 * feed) — e.g. "Lechnerstraße" at `(48.19659, 16.404836)` has 3 features
 * (`HLINIEN` `"77A,N75"`/`"N75"`/`"N75"`, two of the three byte-identical
 * apart from `OBJECTID`). A coordinate held by exactly one row is matched
 * directly by coordinate alone, regardless of name (see pass 2) — a stop
 * that gets renamed in the very reload that also reissues its `OBJECTID`
 * must still match, since the coordinate alone already identifies it
 * uniquely. This key only comes into play to partition a genuinely
 * ambiguous coordinate into sub-groups pass 2 can match FIFO within.
 *
 * Name is folded into this key as a cheap defensive margin against a
 * *coincidental* collision between two differently named stops sharing a
 * coordinate: in the same live fetch, every one of the 1309 multi-feature
 * coordinate groups had identical `HTXT` across all its features —
 * nothing in the live data currently exercises the name distinction, but
 * it costs nothing to keep. `HLINIEN` (served lines) is deliberately NOT
 * part of this key: which line subset a given sub-feature reports can
 * legitimately shift between reloads independent of `OBJECTID`
 * renumbering, and two byte-identical duplicate rows in the same cluster
 * share the same `HLINIEN` anyway, so it would not disambiguate them.
 */
function reconciliationKey(lat: number, lon: number, name: string): string {
  return `${coordKey(lat, lon)}::${name}`
}

/** Pops the first not-yet-claimed row off a pass-2 candidate queue. */
function takeUnclaimed(
  queue: ActiveStopSnapshotRow[] | undefined,
  claimed: ReadonlySet<number>,
): ActiveStopSnapshotRow | undefined {
  if (!queue) {
    return undefined
  }
  while (queue.length > 0) {
    const candidate = queue.shift()
    if (candidate && !claimed.has(candidate.id)) {
      return candidate
    }
  }
  return undefined
}

export function planStopReconciliation(
  snapshot: ActiveStopSnapshotRow[],
  incoming: RawStopEntry[],
): StopImportPlan {
  // A repeated `external_id` inside one batch would race two incoming
  // stops for the same row and then trip the UNIQUE constraint. Keep the
  // first, report the rest — the source is malformed, not the database.
  const seenExternalIds = new Set<string>()
  const duplicateExternalIds: string[] = []
  const stops: RawStopEntry[] = []
  for (const stop of incoming) {
    if (seenExternalIds.has(stop.externalId)) {
      if (!duplicateExternalIds.includes(stop.externalId)) {
        duplicateExternalIds.push(stop.externalId)
      }
      continue
    }
    seenExternalIds.add(stop.externalId)
    stops.push(stop)
  }

  const byExternalId = new Map(snapshot.map((row) => [row.externalId, row]))

  // Pass 2's candidates, grouped by coordinate first. A coordinate held by
  // exactly one row is matched regardless of name (see below) — only a
  // coordinate shared by more than one row is ambiguous enough to need the
  // (coordinate, name) partitioning, queued per key rather than required
  // to be globally unique, since an OBJECTID reissue can renumber several
  // rows that share one physical stop's coordinate and name at once (see
  // reconciliationKey()'s doc comment). Which specific row within such a
  // cluster a given incoming feature ends up paired with is arbitrary —
  // both are fully overwritten by updateStopIdentity() regardless — the
  // only invariant that matters is that the cluster's row *count* is
  // preserved instead of every row in it reading as "missing" plus a
  // same-sized batch of "new" inserts.
  const byCoord = new Map<string, ActiveStopSnapshotRow[]>()
  for (const row of snapshot) {
    const key = coordKey(row.lat, row.lon)
    const list = byCoord.get(key)
    if (list) {
      list.push(row)
    } else {
      byCoord.set(key, [row])
    }
  }
  const byReconciliationKey = new Map<string, ActiveStopSnapshotRow[]>()
  for (const rows of byCoord.values()) {
    if (rows.length <= 1) {
      continue
    }
    for (const row of rows) {
      const key = reconciliationKey(row.lat, row.lon, row.name)
      const queue = byReconciliationKey.get(key)
      if (queue) {
        queue.push(row)
      } else {
        byReconciliationKey.set(key, [row])
      }
    }
  }

  const claimedRowIds = new Set<number>()
  const entries: (StopPlanEntry | undefined)[] = new Array(stops.length).fill(undefined)

  function claim(index: number, stop: RawStopEntry, rowId: number, match: StopMatchKind): void {
    claimedRowIds.add(rowId)
    entries[index] = { incoming: stop, rowId, match }
  }

  // Pass 1 — id *and* coordinate agree: the unchanged stop. This must
  // sweep the whole batch before pass 2 runs, so a stop that did not move
  // holds its row before coordinates are handed out to renumbered ones.
  stops.forEach((stop, index) => {
    const row = byExternalId.get(stop.externalId)
    if (
      row &&
      !claimedRowIds.has(row.id) &&
      coordKey(row.lat, row.lon) === coordKey(stop.lat, stop.lon)
    ) {
      claim(index, stop, row.id, 'exact')
    }
  })

  // Pass 2 — coordinate, ranked above a bare `external_id` hit for the
  // same reason as before: the coordinate is a property an `OBJECTID`
  // reissue provably leaves alone, whereas the id itself may now belong
  // to a different physical stop. A coordinate held by exactly one row
  // matches regardless of name — an incidental rename in the same reload
  // that also reissues the id must not read as a retirement-plus-insert
  // (or worse, let a reused id claim this unrelated row in pass 3). Only
  // a coordinate shared by more than one row is genuinely ambiguous and
  // falls back to the (coordinate, name) queues built above.
  stops.forEach((stop, index) => {
    if (entries[index]) {
      return
    }
    const coordCandidates = byCoord.get(coordKey(stop.lat, stop.lon))
    if (!coordCandidates) {
      return
    }
    if (coordCandidates.length === 1) {
      const [onlyCandidate] = coordCandidates
      if (onlyCandidate && !claimedRowIds.has(onlyCandidate.id)) {
        claim(index, stop, onlyCandidate.id, 'coordinate')
      }
      return
    }
    const key = reconciliationKey(stop.lat, stop.lon, stop.name)
    const candidate = takeUnclaimed(byReconciliationKey.get(key), claimedRowIds)
    if (candidate) {
      claim(index, stop, candidate.id, 'coordinate')
    }
  })

  // Pass 3 — `external_id` only: a stop that genuinely moved (id stable,
  // coordinate changed). Kept as a match rather than requiring the
  // coordinate to agree, which would misread every relocated stop as a
  // retirement plus an insert.
  stops.forEach((stop, index) => {
    if (entries[index]) {
      return
    }
    const row = byExternalId.get(stop.externalId)
    if (row && !claimedRowIds.has(row.id)) {
      claim(index, stop, row.id, 'external-id')
    }
  })

  // Pass 4 — genuinely new.
  stops.forEach((stop, index) => {
    if (!entries[index]) {
      entries[index] = { incoming: stop, rowId: null, match: 'new' }
    }
  })

  const resolved = entries as StopPlanEntry[]
  const snapshotById = new Map(snapshot.map((row) => [row.id, row]))

  // Only a *matched* entry can force a vacate. An entry planned as `new`
  // cannot collide with an unclaimed active row (pass 3 would have matched
  // it), and a collision with a soft-deleted row is the intended
  // resurrection path through `upsertStop`'s ON CONFLICT.
  const vacateExternalIds: string[] = []
  for (const entry of resolved) {
    if (entry.rowId === null) {
      continue
    }
    const row = snapshotById.get(entry.rowId)
    if (row && row.externalId !== entry.incoming.externalId) {
      vacateExternalIds.push(entry.incoming.externalId)
    }
  }

  const missingRowIds = snapshot.filter((row) => !claimedRowIds.has(row.id)).map((row) => row.id)

  const stats: StopReconciliationStats = {
    activeBefore: snapshot.length,
    incoming: incoming.length,
    exact: 0,
    coordinate: 0,
    externalId: 0,
    new: 0,
    missing: missingRowIds.length,
    duplicateExternalIds: duplicateExternalIds.length,
  }
  for (const entry of resolved) {
    if (entry.match === 'exact') stats.exact++
    else if (entry.match === 'coordinate') stats.coordinate++
    else if (entry.match === 'external-id') stats.externalId++
    else stats.new++
  }

  return { entries: resolved, missingRowIds, vacateExternalIds, duplicateExternalIds, stats }
}

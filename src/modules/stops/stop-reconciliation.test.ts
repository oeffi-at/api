// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import type { RawStopEntry } from '../shared/static-transit-data-provider.js'
import { planStopReconciliation } from './stop-reconciliation.js'
import type { ActiveStopSnapshotRow } from './stops-repository.js'

/**
 * The scenarios that matter here are the ones a live `OBJECTID` reissue
 * can produce (ADR-0011's Nachtraege): a wholesale renumbering, and — the
 * case the first fix missed — a renumbering that permutes or reuses ids,
 * where an incoming id is one another stop held before the reload.
 */

const COORD_A = { lat: 48.2, lon: 16.3 }
const COORD_B = { lat: 48.21, lon: 16.31 }
const COORD_C = { lat: 48.22, lon: 16.32 }

function row(
  id: number,
  externalId: string,
  coord: { lat: number; lon: number },
  name = 'Stop',
): ActiveStopSnapshotRow {
  return { id, externalId, name, lat: coord.lat, lon: coord.lon }
}

function stop(
  externalId: string,
  coord: { lat: number; lon: number },
  name = 'Stop',
): RawStopEntry {
  return {
    externalId,
    name,
    shortName: null,
    lat: coord.lat,
    lon: coord.lon,
    lineNames: [],
  }
}

describe('planStopReconciliation', () => {
  it('matches an unchanged stop on id and coordinate together', () => {
    const plan = planStopReconciliation([row(1, '100', COORD_A)], [stop('100', COORD_A)])

    expect(plan.entries).toHaveLength(1)
    expect(plan.entries[0]).toMatchObject({ rowId: 1, match: 'exact' })
    expect(plan.missingRowIds).toEqual([])
    expect(plan.vacateExternalIds).toEqual([])
  })

  it('reconciles a wholesale renumbering by coordinate, retiring nothing', () => {
    const snapshot = [row(1, '100', COORD_A), row(2, '200', COORD_B), row(3, '300', COORD_C)]
    const incoming = [stop('900', COORD_A), stop('901', COORD_B), stop('902', COORD_C)]

    const plan = planStopReconciliation(snapshot, incoming)

    expect(plan.entries.map((e) => e.match)).toEqual(['coordinate', 'coordinate', 'coordinate'])
    expect(plan.entries.map((e) => e.rowId)).toEqual([1, 2, 3])
    expect(plan.missingRowIds).toEqual([])
  })

  it('keeps each row with its own coordinate when the reissue swaps two ids', () => {
    // Before: id 1 -> coordinate A, id 2 -> coordinate B.
    // After:  id 2 -> coordinate A, id 1 -> coordinate B.
    // The physical stops did not move, only their OBJECTIDs traded places.
    const snapshot = [row(10, '1', COORD_A), row(20, '2', COORD_B)]
    const incoming = [stop('2', COORD_A), stop('1', COORD_B)]

    const plan = planStopReconciliation(snapshot, incoming)

    expect(plan.entries.map((e) => e.match)).toEqual(['coordinate', 'coordinate'])
    // The internal row id stays with its physical coordinate — everything
    // referencing it (stop_lines, and any future stop reference) follows
    // the right stop rather than being silently swapped.
    expect(plan.entries[0]).toMatchObject({ rowId: 10 })
    expect(plan.entries[1]).toMatchObject({ rowId: 20 })
    expect(plan.missingRowIds).toEqual([])
    // Both ids change hands, so both must be freed before the updates run.
    expect(plan.vacateExternalIds.sort()).toEqual(['1', '2'])
  })

  it('does not hand a row to a different physical stop when a new id reuses an old one', () => {
    // '200' is reissued for the stop at coordinate A, while the stop that
    // used to be '200' (coordinate B) comes back as '300'.
    const snapshot = [row(10, '100', COORD_A), row(20, '200', COORD_B)]
    const incoming = [stop('200', COORD_A), stop('300', COORD_B)]

    const plan = planStopReconciliation(snapshot, incoming)

    expect(plan.entries[0]).toMatchObject({ rowId: 10, match: 'coordinate' })
    expect(plan.entries[1]).toMatchObject({ rowId: 20, match: 'coordinate' })
    expect(plan.missingRowIds).toEqual([])
    // Both incoming ids differ from the one their row holds today, so both
    // are freed first — '300' too, since a retired row could still hold it.
    expect(plan.vacateExternalIds.sort()).toEqual(['200', '300'])
  })

  it('handles a partial renumbering, mixing exact and coordinate matches', () => {
    const snapshot = [row(1, '100', COORD_A), row(2, '200', COORD_B)]
    const incoming = [stop('100', COORD_A), stop('999', COORD_B)]

    const plan = planStopReconciliation(snapshot, incoming)

    expect(plan.entries.map((e) => e.match)).toEqual(['exact', 'coordinate'])
    expect(plan.entries.map((e) => e.rowId)).toEqual([1, 2])
    expect(plan.vacateExternalIds).toEqual(['999'])
  })

  it('follows a stop that genuinely moved via its stable id, not as a retire-plus-insert', () => {
    const snapshot = [row(1, '100', COORD_A)]
    const incoming = [stop('100', COORD_C)]

    const plan = planStopReconciliation(snapshot, incoming)

    expect(plan.entries[0]).toMatchObject({ rowId: 1, match: 'external-id' })
    expect(plan.missingRowIds).toEqual([])
    // The row keeps the id it already had, so nothing needs freeing.
    expect(plan.vacateExternalIds).toEqual([])
  })

  it('lets an unchanged stop keep its row before a moved stop can claim the coordinate', () => {
    // '200' moves onto coordinate A, where '100' already sits unchanged.
    // Pass 1 must settle '100' first, or the moved stop would take row 1.
    const snapshot = [row(1, '100', COORD_A), row(2, '200', COORD_B)]
    const incoming = [stop('200', COORD_A), stop('100', COORD_A)]

    const plan = planStopReconciliation(snapshot, incoming)

    expect(plan.entries[1]).toMatchObject({ rowId: 1, match: 'exact' })
    expect(plan.entries[0]).toMatchObject({ rowId: 2, match: 'external-id' })
    expect(plan.missingRowIds).toEqual([])
  })

  it('reconciles a multi-feature cluster sharing one coordinate and name after a full renumbering (e.g. "Lechnerstraße", 3 WFS features per physical stop)', () => {
    // A live OEFFHALTESTOGD fetch on 2026-09-06 found "Lechnerstraße" at
    // (48.19659, 16.404836) emitted 3 WFS features (HLINIEN
    // "77A,N75"/"N75"/"N75", two byte-identical apart from OBJECTID) — one
    // of 1309 such multi-feature coordinate groups (4652 stops, 44.7% of
    // the whole feed). A full OBJECTID renumbering of such a cluster must
    // reconcile onto the same 3 rows, not read all 3 as "missing" plus 3
    // "new" inserts.
    const snapshot = [
      row(1, '100', COORD_A, 'Lechnerstraße'),
      row(2, '101', COORD_A, 'Lechnerstraße'),
      row(3, '102', COORD_A, 'Lechnerstraße'),
    ]
    const incoming = [
      stop('900', COORD_A, 'Lechnerstraße'),
      stop('901', COORD_A, 'Lechnerstraße'),
      stop('902', COORD_A, 'Lechnerstraße'),
    ]

    const plan = planStopReconciliation(snapshot, incoming)

    expect(plan.entries.map((e) => e.match)).toEqual(['coordinate', 'coordinate', 'coordinate'])
    // Which incoming feature lands on which row id is unspecified by
    // design — only that all 3 rows are claimed, none left missing, none
    // inserted as new.
    expect(new Set(plan.entries.map((e) => e.rowId))).toEqual(new Set([1, 2, 3]))
    expect(plan.missingRowIds).toEqual([])
  })

  it('matches a uniquely located stop by coordinate alone even when it is renamed in the same reload that reissues its id', () => {
    // Caught by automated review on the (coordinate, name) key: requiring
    // the name to match too would make a rename-plus-renumbering miss
    // pass 2 entirely and fall through to pass 3/4 — retiring the row and
    // inserting a new one (losing the stable internal id and its
    // stop_lines associations) or, worse, letting a reused external_id
    // claim this unrelated row in pass 3. A coordinate held by exactly
    // one row is unambiguous on its own, so it must match regardless of
    // a simultaneous name change.
    const snapshot = [row(1, '100', COORD_A, 'Old Name')]
    const incoming = [stop('900', COORD_A, 'New Name')]

    const plan = planStopReconciliation(snapshot, incoming)

    expect(plan.entries[0]).toMatchObject({ rowId: 1, match: 'coordinate' })
    expect(plan.missingRowIds).toEqual([])
  })

  it('does not cross-match two different-named stops that happen to share a coordinate', () => {
    // A coincidental collision between two *different* physical stops on
    // the same rounded coordinate — never observed in a live
    // OEFFHALTESTOGD fetch (0 of 1309 multi-feature coordinate groups had
    // mixed names), but reconciliationKey()'s name component exists
    // specifically to guard against it. Renumbering one of them must not
    // claim the other's row just because the coordinate matches.
    const snapshot = [row(1, '100', COORD_A, 'Stop A'), row(2, '200', COORD_A, 'Stop B')]
    const incoming = [stop('900', COORD_A, 'Stop A')]

    const plan = planStopReconciliation(snapshot, incoming)

    expect(plan.entries[0]).toMatchObject({ rowId: 1, match: 'coordinate' })
    // Row 2 ("Stop B") is a different physical stop that did not reappear
    // in this batch — it must stay missing, not get claimed by "Stop A".
    expect(plan.missingRowIds).toEqual([2])
  })

  it('inserts a genuinely new stop and retires one that disappeared', () => {
    const snapshot = [row(1, '100', COORD_A)]
    const incoming = [stop('200', COORD_B)]

    const plan = planStopReconciliation(snapshot, incoming)

    expect(plan.entries[0]).toMatchObject({ rowId: null, match: 'new' })
    expect(plan.missingRowIds).toEqual([1])
    // A `new` entry never forces a vacate: it cannot collide with an
    // unclaimed active row, and a collision with a retired row is the
    // intended resurrection path.
    expect(plan.vacateExternalIds).toEqual([])
  })

  it('keeps the first of a repeated external_id in one batch and reports the rest', () => {
    const snapshot: ActiveStopSnapshotRow[] = []
    const incoming = [stop('100', COORD_A), stop('100', COORD_B)]

    const plan = planStopReconciliation(snapshot, incoming)

    expect(plan.entries).toHaveLength(1)
    expect(plan.entries[0]?.incoming.lat).toBe(COORD_A.lat)
    expect(plan.duplicateExternalIds).toEqual(['100'])
  })

  it('matches coordinates that differ below the 6-decimal rounding precision', () => {
    const snapshot = [row(1, '100', { lat: 48.2000001, lon: 16.3000001 })]
    const incoming = [stop('900', COORD_A)]

    const plan = planStopReconciliation(snapshot, incoming)

    expect(plan.entries[0]).toMatchObject({ rowId: 1, match: 'coordinate' })
  })

  it('returns an empty plan for an empty batch, leaving every row missing', () => {
    const snapshot = [row(1, '100', COORD_A), row(2, '200', COORD_B)]

    const plan = planStopReconciliation(snapshot, [])

    expect(plan.entries).toEqual([])
    expect(plan.missingRowIds).toEqual([1, 2])
  })

  it('counts how every incoming stop was resolved', () => {
    const snapshot = [
      row(1, '100', COORD_A),
      row(2, '200', COORD_B),
      row(3, '300', { lat: 48.3, lon: 16.4 }),
      row(4, '400', { lat: 48.4, lon: 16.5 }),
    ]
    const incoming = [
      stop('100', COORD_A), // exact
      stop('999', COORD_B), // coordinate (renumbered)
      stop('300', COORD_C), // external-id (moved)
      stop('500', { lat: 48.5, lon: 16.6 }), // new
      stop('500', { lat: 48.5, lon: 16.6 }), // duplicate
    ]

    expect(planStopReconciliation(snapshot, incoming).stats).toEqual({
      activeBefore: 4,
      incoming: 5,
      exact: 1,
      coordinate: 1,
      externalId: 1,
      new: 1,
      missing: 1,
      duplicateExternalIds: 1,
    })
  })

  // A cron gap can skip several upstream reloads: the next import sees ids
  // that share nothing with the previous set. Reconciliation must only
  // depend on the pre-import snapshot, not on the immediately preceding
  // OBJECTID set — so a third full renumbering has to resolve just as well.
  it('stays stable across repeated full renumberings, each against the result of the last', () => {
    const coords = Array.from({ length: 6 }, (_, i) => ({
      lat: 48.1 + i / 100,
      lon: 16.2 + i / 100,
    }))
    // Two features sharing one coordinate and name, like "Lechnerstraße".
    const cluster = { lat: 48.5, lon: 16.5 }
    let snapshot: ActiveStopSnapshotRow[] = [
      ...coords.map((c, i) => row(i + 1, `a${i}`, c, `Stop ${i}`)),
      row(7, 'a-cluster-1', cluster, 'Cluster'),
      row(8, 'a-cluster-2', cluster, 'Cluster'),
    ]

    for (const prefix of ['b', 'c']) {
      const incoming = [
        ...coords.map((c, i) => stop(`${prefix}${i}`, c, `Stop ${i}`)),
        stop(`${prefix}-cluster-1`, cluster, 'Cluster'),
        stop(`${prefix}-cluster-2`, cluster, 'Cluster'),
      ]
      const plan = planStopReconciliation(snapshot, incoming)

      expect(plan.missingRowIds).toEqual([])
      expect(plan.stats.new).toBe(0)
      expect(plan.stats.coordinate).toBe(8)
      expect(new Set(plan.entries.map((e) => e.rowId)).size).toBe(8)

      // Carry the plan out the way run-static-data-import.ts does.
      snapshot = plan.entries.map((e) => ({
        id: e.rowId ?? -1,
        externalId: e.incoming.externalId,
        name: e.incoming.name,
        lat: e.incoming.lat,
        lon: e.incoming.lon,
      }))
    }
  })
})

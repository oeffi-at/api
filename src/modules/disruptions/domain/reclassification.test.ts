// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { countChanged, planReclassification } from './reclassification.js'
import type { ReclassificationCandidate } from './reclassification.js'

function candidate(overrides: Partial<ReclassificationCandidate> = {}): ReclassificationCandidate {
  return {
    id: 1,
    publicId: 'slug-1',
    categoryId: 3,
    title: 'U1: Verspätungen',
    resumeTimeSeconds: null,
    kind: 'disruption',
    isStopChange: false,
    classifierVersion: 1,
    ...overrides,
  }
}

describe('planReclassification', () => {
  it('skips rows whose classifierVersion already matches the target', () => {
    const outcomes = planReclassification([candidate({ classifierVersion: 3 })], 3)
    expect(outcomes).toEqual([])
  })

  it('skips rows whose classifierVersion is newer than the target', () => {
    const outcomes = planReclassification([candidate({ classifierVersion: 5 })], 3)
    expect(outcomes).toEqual([])
  })

  it('reclassifies a stale renaming title as a stop change (ADR-0016)', () => {
    const outcomes = planReclassification(
      [
        candidate({
          id: 42,
          publicId: 'umbenennung-slug',
          title: 'D, 1, 2, 46, 49, 71: Umbenennung einer Haltestelle',
          classifierVersion: 2,
        }),
      ],
      3,
    )

    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]).toEqual({
      id: 42,
      publicId: 'umbenennung-slug',
      from: { kind: 'disruption', isStopChange: false, classifierVersion: 2 },
      to: { kind: 'disruption', isStopChange: true },
      changed: true,
    })
    expect(countChanged(outcomes)).toBe(1)
  })

  it('marks a stale row as unchanged when reclassification agrees with the stored value', () => {
    const outcomes = planReclassification(
      [candidate({ id: 7, title: 'U1: Verspätungen', classifierVersion: 2 })],
      3,
    )

    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]?.changed).toBe(false)
    expect(outcomes[0]?.to).toEqual({ kind: 'disruption', isStopChange: false })
    expect(countChanged(outcomes)).toBe(0)
  })

  it('reclassifies an elevator-category row to kind elevator regardless of title', () => {
    const outcomes = planReclassification(
      [candidate({ id: 9, categoryId: 1, kind: 'disruption', classifierVersion: 1 })],
      3,
    )

    expect(outcomes[0]?.to.kind).toBe('elevator')
    expect(outcomes[0]?.changed).toBe(true)
  })

  it('processes a mixed batch, returning one outcome per in-scope row', () => {
    const outcomes = planReclassification(
      [
        candidate({ id: 1, classifierVersion: 3 }), // up to date, excluded
        candidate({ id: 2, classifierVersion: 1 }), // stale, unchanged
        candidate({
          id: 3,
          title: 'Haltestelle Burggasse wurde umbenannt',
          classifierVersion: 2,
        }), // stale, changed
      ],
      3,
    )

    expect(outcomes.map((o) => o.id)).toEqual([2, 3])
    expect(countChanged(outcomes)).toBe(1)
  })
})

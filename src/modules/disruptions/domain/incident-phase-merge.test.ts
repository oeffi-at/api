// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { planIncidentPhaseMerges } from './incident-phase-merge.js'
import type { IncidentPhaseCandidate } from './incident-phase-merge.js'

const START = new Date('2026-11-20T16:05:00Z')

function phase(
  id: number,
  status: 'active' | 'deleted',
  overrides: Partial<IncidentPhaseCandidate> = {},
): IncidentPhaseCandidate {
  return {
    id,
    publicId: `p-${id}`,
    kind: 'disruption',
    status,
    title: '12: Verkehrsunfall',
    startTime: START,
    lineNames: ['12'],
    isStopNotice: false,
    firstSeenAt: new Date('2026-11-20T16:20:02Z'),
    deletedAt: status === 'deleted' ? new Date('2026-11-20T16:25:02Z') : null,
    ...overrides,
  }
}

describe('planIncidentPhaseMerges', () => {
  it('folds a concluded phase into the active phase (Linie 12, 20.11.2026)', () => {
    const plan = planIncidentPhaseMerges([phase(1, 'active'), phase(2, 'deleted')])
    expect(plan).toHaveLength(1)
    expect(plan[0]!.survivor.id).toBe(1)
    expect(plan[0]!.folded.map((f) => f.id)).toEqual([2])
  })

  it('keeps the newer active phase even when the concluded one is older', () => {
    const plan = planIncidentPhaseMerges([phase(1, 'deleted'), phase(5, 'active')])
    expect(plan[0]!.survivor.id).toBe(5)
    expect(plan[0]!.folded.map((f) => f.id)).toEqual([1])
  })

  it('orders several concluded phases oldest first', () => {
    const plan = planIncidentPhaseMerges([
      phase(3, 'deleted', { firstSeenAt: new Date('2026-11-20T16:40:00Z') }),
      phase(2, 'deleted', { firstSeenAt: new Date('2026-11-20T16:20:00Z') }),
      phase(4, 'active'),
    ])
    expect(plan[0]!.folded.map((f) => f.id)).toEqual([2, 3])
  })

  it('waits while all phases are still active', () => {
    expect(planIncidentPhaseMerges([phase(1, 'active'), phase(2, 'active')])).toEqual([])
  })

  it('leaves a concluded phase alone when it matches several active ones', () => {
    expect(
      planIncidentPhaseMerges([phase(1, 'active'), phase(2, 'active'), phase(3, 'deleted')]),
    ).toEqual([])
  })

  it('keeps the phase that ended last when all phases have ended', () => {
    const plan = planIncidentPhaseMerges([
      phase(1, 'deleted', { deletedAt: new Date('2026-11-20T16:30:00Z') }),
      phase(2, 'deleted', {
        firstSeenAt: new Date('2026-11-20T16:40:00Z'),
        deletedAt: new Date('2026-11-20T17:30:00Z'),
      }),
      phase(3, 'deleted', {
        firstSeenAt: new Date('2026-11-20T16:30:00Z'),
        deletedAt: new Date('2026-11-20T16:45:00Z'),
      }),
    ])
    expect(plan).toHaveLength(1)
    expect(plan[0]!.survivor.id).toBe(2)
    expect(plan[0]!.folded.map((f) => f.id)).toEqual([1, 3])
  })

  it('orders phases published in the same tick by when they ended (18: Rettungseinsatz, 19.11.2026)', () => {
    // Both seen at 17:55; the "Fahrtbehinderung …" phase got the higher id
    // and ended first, "Nach einer Fahrtbehinderung …" ended last.
    const plan = planIncidentPhaseMerges([
      phase(1, 'deleted', { deletedAt: new Date('2026-11-19T18:40:00Z') }),
      phase(2, 'deleted', { deletedAt: new Date('2026-11-19T18:05:00Z') }),
    ])
    expect(plan[0]!.survivor.id).toBe(1)
    expect(plan[0]!.folded.map((f) => f.id)).toEqual([2])
  })

  it('keeps separate incidents apart in one batch', () => {
    const plan = planIncidentPhaseMerges([
      phase(1, 'active'),
      phase(2, 'deleted'),
      phase(3, 'active', { title: '71: Verkehrsunfall', lineNames: ['71'] }),
      phase(4, 'deleted', { title: '71: Verkehrsunfall', lineNames: ['71'] }),
    ])
    expect(plan.map((m) => [m.survivor.id, m.folded.map((f) => f.id)])).toEqual([
      [1, [2]],
      [3, [4]],
    ])
  })

  it.each([
    ['another title', { title: '12: Schadhafter PKW' }],
    ['another start minute', { startTime: new Date('2026-11-20T16:06:00Z') }],
    ['other lines', { lineNames: ['12', '33'] }],
    ['no lines', { lineNames: [] }],
    ['no start time', { startTime: null }],
    ['a stop notice', { isStopNotice: true }],
    ['another kind', { kind: 'construction' }],
  ])('does not merge with %s', (_label, overrides) => {
    expect(planIncidentPhaseMerges([phase(1, 'active'), phase(2, 'deleted', overrides)])).toEqual(
      [],
    )
  })

  it.each([
    ['construction', { kind: 'construction' }],
    ['elevator', { kind: 'elevator' }],
  ])('leaves %s phases alone', (_label, overrides) => {
    expect(
      planIncidentPhaseMerges([phase(1, 'active', overrides), phase(2, 'deleted', overrides)]),
    ).toEqual([])
  })

  it('treats the same start minute as the same incident', () => {
    const plan = planIncidentPhaseMerges([
      phase(1, 'active'),
      phase(2, 'deleted', { startTime: new Date('2026-11-20T16:05:40Z') }),
    ])
    expect(plan).toHaveLength(1)
  })
})

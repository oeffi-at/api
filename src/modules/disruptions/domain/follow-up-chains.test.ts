// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { isFollowUpOf, planFollowUpChains } from './follow-up-chains.js'
import type { FollowUpCandidate } from './follow-up-chains.js'

// 26E Donaufelder Straße: 04:45–23:59 Vienna each day (CET, UTC+1).
function day(n: number, overrides: Partial<FollowUpCandidate> = {}): FollowUpCandidate {
  const date = `2026-11-${String(10 + n).padStart(2, '0')}`
  return {
    id: n,
    publicId: `26e-donaufelder-strasse-${date}`,
    providerId: 'wiener-linien',
    kind: 'construction',
    categoryId: 3,
    isNews: false,
    status: 'deleted',
    title: 'Haltestelle Donaufelder Straße verlegt',
    description: 'Wegen Bauarbeiten hält die Linie 26E 50 m weiter.',
    groupingKey: 'v2|key',
    lineNames: ['26E'],
    externalIds: ['R1234-26E'],
    firstSeenAt: new Date(`${date}T03:45:00Z`),
    deletedAt: new Date(`${date}T23:01:00Z`),
    endTime: new Date(`${date}T22:59:00Z`),
    resumeTime: null,
    ...overrides,
  }
}

describe('isFollowUpOf', () => {
  it('links the next morning’s word-identical re-issue', () => {
    expect(isFollowUpOf(day(1), day(2))).toBe(true)
  })

  it('needs a shared external id, the same category and the same lines', () => {
    expect(isFollowUpOf(day(1), day(2, { externalIds: ['R9999-26E'] }))).toBe(false)
    expect(isFollowUpOf(day(1), day(2, { categoryId: 2 }))).toBe(false)
    expect(isFollowUpOf(day(1), day(2, { lineNames: ['26E', '25'] }))).toBe(false)
    expect(isFollowUpOf(day(1), day(2, { description: 'Andere Baustelle' }))).toBe(false)
  })

  it('ignores line order and duplicates', () => {
    const a = day(1, { lineNames: ['25', '26', '27', 'N20'] })
    const b = day(2, { lineNames: ['N20', '27', '26', '25', '26'] })
    expect(isFollowUpOf(a, b)).toBe(true)
  })

  it('does not link an active earlier one, an early withdrawal or a late reappearance', () => {
    expect(isFollowUpOf(day(1, { status: 'active', deletedAt: null }), day(2))).toBe(false)
    expect(isFollowUpOf(day(1, { deletedAt: new Date('2026-11-11T15:00:00Z') }), day(2))).toBe(
      false,
    )
    expect(isFollowUpOf(day(1), day(2, { firstSeenAt: new Date('2026-11-12T09:00:00Z') }))).toBe(
      false,
    )
  })

  it('never links elevator notices', () => {
    expect(isFollowUpOf(day(1, { kind: 'elevator' }), day(2, { kind: 'elevator' }))).toBe(false)
  })
})

describe('planFollowUpChains', () => {
  it('folds a daily run into its oldest member and leaves gaps as separate chains', () => {
    const run = [day(1), day(2), day(3), day(4, { status: 'active', deletedAt: null })]
    // Day 6 comes back after a day without the notice: a new chain.
    const later = [day(6), day(7, { status: 'active', deletedAt: null })]
    const unrelated = day(8, { id: 80, externalIds: ['R5555-5B'], lineNames: ['5B'] })

    const chains = planFollowUpChains([...later, unrelated, ...run])

    expect(chains.map((c) => [c.canonical.id, c.followUps.map((f) => f.id)])).toEqual([
      [1, [2, 3, 4]],
      [6, [7]],
    ])
  })

  it('joins a group of slots sharing one text across days', () => {
    const group = (n: number, ids: string[], id = n) =>
      day(n, { id, externalIds: ids, lineNames: ['25', '26', '27', 'N20'] })
    const chains = planFollowUpChains([
      group(1, ['R1-25', 'R1-26', 'R1-27', 'R1-N20']),
      group(2, ['R1-25', 'R1-26']),
      group(2, ['R1-27', 'R1-N20'], 20),
    ])
    expect(chains).toHaveLength(1)
    expect(chains[0]?.canonical.id).toBe(1)
    expect(chains[0]?.followUps.map((f) => f.id).sort()).toEqual([2, 20])
  })
})

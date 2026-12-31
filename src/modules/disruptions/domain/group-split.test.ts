// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { legacyKeyExternalIds, planGroupSplit, resolveGroupSplitDecisions } from './group-split.js'
import type { GroupMember, PersistedGroupMember } from './group-split.js'

const T0 = 1_700_000_000

function member(
  externalId: string,
  groupingKey: string,
  firstSeenOffsetSeconds: number,
): GroupMember {
  return { externalId, groupingKey, firstSeenSeconds: T0 + firstSeenOffsetSeconds }
}

describe('planGroupSplit', () => {
  it('keeps a single-member group untouched', () => {
    const decisions = planGroupSplit([member('a', 'k1', 0)])
    expect(decisions).toEqual([{ type: 'keep', externalId: 'a' }])
  })

  it('keeps every member when they all still share the same grouping key', () => {
    // The intended, correct case ADR-0015 documents: 14 stops reporting
    // byte-identical text for one real construction closure.
    const decisions = planGroupSplit([
      member('a', 'k1', 0),
      member('b', 'k1', 10),
      member('c', 'k1', 20),
    ])
    expect(decisions).toEqual([
      { type: 'keep', externalId: 'a' },
      { type: 'keep', externalId: 'b' },
      { type: 'keep', externalId: 'c' },
    ])
  })

  it('splits out a member whose grouping key no longer matches the rest, keeping the oldest', () => {
    // The live-observed bug: "I20260909-0007" (construction) and
    // "R2359-125"/"R2373-125" (their own, differently-worded per-stop
    // messages) ended up sharing one Disruption.
    const decisions = planGroupSplit([
      member('I20260909-0007', 'construction-key', 0),
      member('R2359-125', 'ersatzbus-key', 100),
      member('R2373-125', 'gleisbau-key', 200),
    ])
    expect(decisions).toEqual([
      { type: 'keep', externalId: 'I20260909-0007' },
      { type: 'split', externalId: 'R2359-125' },
      { type: 'split', externalId: 'R2373-125' },
    ])
  })

  it("keeps the oldest member's key as the survivor regardless of list order", () => {
    const decisions = planGroupSplit([
      member('newer', 'key-b', 500),
      member('oldest', 'key-a', 0),
      member('newest', 'key-b', 900),
    ])
    expect(decisions).toEqual([
      { type: 'split', externalId: 'newer' },
      { type: 'keep', externalId: 'oldest' },
      { type: 'split', externalId: 'newest' },
    ])
  })

  it('handles more than two distinct keys, splitting every non-surviving cluster', () => {
    const decisions = planGroupSplit([
      member('a', 'k1', 0),
      member('b', 'k2', 50),
      member('c', 'k3', 60),
      member('d', 'k1', 70),
    ])
    expect(decisions).toEqual([
      { type: 'keep', externalId: 'a' },
      { type: 'split', externalId: 'b' },
      { type: 'split', externalId: 'c' },
      { type: 'keep', externalId: 'd' },
    ])
  })
})

function persisted(
  externalId: string,
  groupingKey: string | null,
  firstSeenOffsetSeconds: number,
): PersistedGroupMember {
  return { externalId, groupingKey, firstSeenSeconds: T0 + firstSeenOffsetSeconds }
}

describe('resolveGroupSplitDecisions', () => {
  it('never falls back an unresolved member to another member’s key — regression for the poisoned "last writer wins" fallback', () => {
    // Live bug this guards against: a disruption's own shared
    // `disruptions.grouping_key` column always reflects whichever member
    // most recently reimported (docs/adr/0029). Before this fix, a member
    // with no persisted key of its own (pre-migration row, never
    // reimported since 20260917110000) fell back to that shared column —
    // which, here, happens to equal the actively-reimporting member's own
    // fresh key, making them look identical even though nothing is
    // actually known about the silent member's real content.
    const persistedMembers = [
      persisted('I20260909-0007', 'construction-key', 0), // reimports every tick
      persisted('R2359-125', null, 100), // never reimported since migration
    ]
    const freshKeyByExternalId = new Map([['I20260909-0007', 'construction-key']])

    const decisions = resolveGroupSplitDecisions(persistedMembers, freshKeyByExternalId)

    // Only the resolved member is judged at all — a lone resolved member
    // can never trigger a split by itself, and the unresolved member is
    // left out of the decision list entirely rather than being silently
    // classified as "keep" via a guessed-at key.
    expect(decisions).toEqual([{ type: 'keep', externalId: 'I20260909-0007' }])
    expect(decisions.some((d) => d.externalId === 'R2359-125')).toBe(false)
  })

  it('detects real divergence between two members with their own known persisted keys', () => {
    const persistedMembers = [
      persisted('I20260909-0007', 'construction-key', 0),
      persisted('R2359-125', 'ersatzbus-key', 100),
    ]
    const freshKeyByExternalId = new Map([['I20260909-0007', 'construction-key']])

    const decisions = resolveGroupSplitDecisions(persistedMembers, freshKeyByExternalId)

    expect(decisions).toEqual([
      { type: 'keep', externalId: 'I20260909-0007' },
      { type: 'split', externalId: 'R2359-125' },
    ])
  })

  it('prefers a fresh, just-reimported key over a stale persisted one for the same member', () => {
    const persistedMembers = [persisted('a', 'stale-key', 0)]
    const freshKeyByExternalId = new Map([['a', 'fresh-key']])

    const decisions = resolveGroupSplitDecisions(persistedMembers, freshKeyByExternalId)

    expect(decisions).toEqual([{ type: 'keep', externalId: 'a' }])
  })
})

describe('grouping key versions (ADR-0037)', () => {
  function persisted(
    externalId: string,
    groupingKey: string | null,
    offset: number,
  ): PersistedGroupMember {
    return { externalId, groupingKey, firstSeenSeconds: T0 + offset }
  }

  it('never compares a legacy key with a v2 key — the same text hashes differently', () => {
    // Oldest member "a" still has its pre-ADR-0037 key; "b" reimported with v2.
    const members = [persisted('a', 'legacyhash', 0), persisted('b', null, 10)]
    const decisions = resolveGroupSplitDecisions(members, new Map([['b', 'v2:k']]))
    expect(decisions).toEqual([{ type: 'keep', externalId: 'b' }])
    expect(legacyKeyExternalIds(members, new Map([['b', 'v2:k']]))).toEqual(['a'])
  })

  it('still splits diverged v2 members while legacy ones are left untouched and reported', () => {
    const members = [
      persisted('old', 'legacyhash', 0),
      persisted('a', 'v2:k1', 10),
      persisted('b', 'v2:k2', 20),
    ]
    expect(resolveGroupSplitDecisions(members, new Map())).toEqual([
      { type: 'keep', externalId: 'a' },
      { type: 'split', externalId: 'b' },
    ])
    expect(legacyKeyExternalIds(members, new Map())).toEqual(['old'])
  })

  it('compares an all-legacy group among itself, as before', () => {
    const members = [persisted('a', 'k1', 0), persisted('b', 'k2', 10)]
    expect(resolveGroupSplitDecisions(members, new Map())).toEqual([
      { type: 'keep', externalId: 'a' },
      { type: 'split', externalId: 'b' },
    ])
    expect(legacyKeyExternalIds(members, new Map())).toEqual([])
  })
})

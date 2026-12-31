// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { planGrouping } from './grouping.js'
import type { ExistingGroup, NewEntry } from './grouping.js'

const T0 = 1_700_000_000

function entry(key: string, groupingKey: string, offsetSeconds: number): NewEntry {
  return { key, groupingKey, startTimeSeconds: T0 + offsetSeconds }
}

describe('planGrouping', () => {
  it('groups two new entries with the same key within the time window into one new group', () => {
    const decisions = planGrouping([], [entry('a', 'k1', 0), entry('b', 'k1', 1000)])

    expect(decisions).toEqual([{ type: 'new-group', entryKeys: ['a', 'b'] }])
  })

  it('splits two new entries with the same key outside the time window into separate groups', () => {
    const decisions = planGrouping([], [entry('a', 'k1', 0), entry('b', 'k1', 2000)])

    expect(decisions).toHaveLength(2)
    expect(decisions).toContainEqual({ type: 'new-group', entryKeys: ['a'] })
    expect(decisions).toContainEqual({ type: 'new-group', entryKeys: ['b'] })
  })

  it('chains three entries where only consecutive pairs are within the window (transitive merge)', () => {
    // a→b diff 1000, b→c diff 1000 (both within window), but a→c diff 2000
    // (outside window) — legacy merges by consecutive difference, not
    // first-to-last, so all three land in one group.
    const decisions = planGrouping(
      [],
      [entry('a', 'k1', 0), entry('b', 'k1', 1000), entry('c', 'k1', 2000)],
    )

    expect(decisions).toEqual([{ type: 'new-group', entryKeys: ['a', 'b', 'c'] }])
  })

  it('never merges entries with different grouping keys', () => {
    const decisions = planGrouping([], [entry('a', 'k1', 0), entry('b', 'k2', 0)])

    expect(decisions).toHaveLength(2)
    expect(decisions).toContainEqual({ type: 'new-group', entryKeys: ['a'] })
    expect(decisions).toContainEqual({ type: 'new-group', entryKeys: ['b'] })
  })

  it('attaches a new entry to a matching existing group within the time window', () => {
    const existing: ExistingGroup[] = [{ id: 'd1', groupingKey: 'k1', startTimeSeconds: T0 }]
    const decisions = planGrouping(existing, [entry('a', 'k1', 500)])

    expect(decisions).toEqual([{ type: 'attach', existingGroupId: 'd1', entryKeys: ['a'] }])
  })

  it('does not attach to an existing group outside the time window — forms a new group instead', () => {
    const existing: ExistingGroup[] = [{ id: 'd1', groupingKey: 'k1', startTimeSeconds: T0 }]
    const decisions = planGrouping(existing, [entry('a', 'k1', 5000)])

    expect(decisions).toEqual([{ type: 'new-group', entryKeys: ['a'] }])
  })

  it('does not attach across different grouping keys even within the time window', () => {
    const existing: ExistingGroup[] = [{ id: 'd1', groupingKey: 'k1', startTimeSeconds: T0 }]
    const decisions = planGrouping(existing, [entry('a', 'k2', 0)])

    expect(decisions).toEqual([{ type: 'new-group', entryKeys: ['a'] }])
  })

  it('collects multiple attachments to the same existing group into one decision', () => {
    const existing: ExistingGroup[] = [{ id: 'd1', groupingKey: 'k1', startTimeSeconds: T0 }]
    const decisions = planGrouping(existing, [entry('a', 'k1', 100), entry('b', 'k1', 200)])

    expect(decisions).toEqual([{ type: 'attach', existingGroupId: 'd1', entryKeys: ['a', 'b'] }])
  })

  it('boundary: exactly at the window size does not attach (strict less-than, matches legacy)', () => {
    const existing: ExistingGroup[] = [{ id: 'd1', groupingKey: 'k1', startTimeSeconds: T0 }]
    const decisions = planGrouping(existing, [entry('a', 'k1', 1800)])

    expect(decisions).toEqual([{ type: 'new-group', entryKeys: ['a'] }])
  })

  it('boundary: exactly at the window size still chains within a new group (no split, matches legacy)', () => {
    const decisions = planGrouping([], [entry('a', 'k1', 0), entry('b', 'k1', 1800)])

    expect(decisions).toEqual([{ type: 'new-group', entryKeys: ['a', 'b'] }])
  })

  it('returns no decisions for no new entries', () => {
    expect(planGrouping([], [])).toEqual([])
  })
})

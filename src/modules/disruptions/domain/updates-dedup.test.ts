// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { dedupeUpdates } from './updates-dedup.js'

describe('dedupeUpdates', () => {
  it('keeps distinct descriptions', () => {
    const result = dedupeUpdates([
      { timestampSeconds: 0, description: 'Erste Meldung' },
      { timestampSeconds: 100, description: 'Zweite Meldung' },
    ])
    expect(result).toHaveLength(2)
  })

  it('collapses the same description within 330 seconds', () => {
    const result = dedupeUpdates([
      { timestampSeconds: 0, description: 'Verspätungen' },
      { timestampSeconds: 30, description: 'Verspätungen' },
    ])
    expect(result).toEqual([{ timestampSeconds: 0, description: 'Verspätungen' }])
  })

  it('collapses the same description across a real ~300s import-tick gap (an earlier 240s window never caught this)', () => {
    const result = dedupeUpdates([
      { timestampSeconds: 0, description: 'Verspätungen' },
      { timestampSeconds: 300, description: 'Verspätungen' },
    ])
    expect(result).toEqual([{ timestampSeconds: 0, description: 'Verspätungen' }])
  })

  it('keeps the same description if more than 330 seconds apart', () => {
    const result = dedupeUpdates([
      { timestampSeconds: 0, description: 'Verspätungen' },
      { timestampSeconds: 400, description: 'Verspätungen' },
    ])
    expect(result).toHaveLength(2)
  })

  it('sorts output chronologically regardless of input order', () => {
    const result = dedupeUpdates([
      { timestampSeconds: 200, description: 'B' },
      { timestampSeconds: 0, description: 'A' },
    ])
    expect(result.map((u) => u.description)).toEqual(['A', 'B'])
  })

  it('returns an empty array for empty input', () => {
    expect(dedupeUpdates([])).toEqual([])
  })

  it('boundary: exactly 330 seconds apart is NOT a duplicate (strict less-than)', () => {
    const result = dedupeUpdates([
      { timestampSeconds: 0, description: 'x' },
      { timestampSeconds: 330, description: 'x' },
    ])
    expect(result).toHaveLength(2)
  })

  it('collapses an extended run of same-text ~300s ticks down to one entry, not every other', () => {
    const description = 'Fahrtbehinderung wegen Stromstörung'
    const run = Array.from({ length: 8 }, (_, i) => ({
      timestampSeconds: i * 300,
      description,
    }))
    expect(dedupeUpdates(run)).toEqual([{ timestampSeconds: 0, description }])
  })

  it('preserves a genuine A -> B -> A sequence instead of collapsing the second A into the first', () => {
    const result = dedupeUpdates([
      { timestampSeconds: 0, description: 'A' },
      { timestampSeconds: 300, description: 'B' },
      { timestampSeconds: 600, description: 'A' },
    ])
    expect(result).toEqual([
      { timestampSeconds: 0, description: 'A' },
      { timestampSeconds: 300, description: 'B' },
      { timestampSeconds: 600, description: 'A' },
    ])
  })
})

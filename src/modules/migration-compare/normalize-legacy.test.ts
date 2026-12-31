// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { normalizeLegacyDisruption } from './normalize-legacy.js'
import type { LegacyDisruption } from './normalize-legacy.js'

function legacyFixture(overrides: Partial<LegacyDisruption> = {}): LegacyDisruption {
  return {
    id: 42,
    title: '  U1 Sperre  ',
    description: 'text',
    description_html: '<p>text</p>',
    start_time: 1_700_000_000,
    end_time: 1_700_003_600,
    resume_time: null,
    category: 'Störung',
    category_id: 7,
    deleted: false,
    timestamp_deleted: null,
    ids: [42, 43],
    kind: 'disruption',
    lines: ['U1', 'U1', 'U3'],
    stations: ['Stephansplatz'],
    ...overrides,
  }
}

describe('normalizeLegacyDisruption', () => {
  it('trims the title and dedupes/sorts line names', () => {
    const result = normalizeLegacyDisruption(legacyFixture())
    expect(result.title).toBe('U1 Sperre')
    expect(result.lineNames).toEqual(['U1', 'U3'])
  })

  it('carries kind, categoryTitle, deleted and timestamps through unchanged', () => {
    const result = normalizeLegacyDisruption(legacyFixture({ deleted: true }))
    expect(result.kind).toBe('disruption')
    expect(result.categoryTitle).toBe('Störung')
    expect(result.deleted).toBe(true)
    expect(result.startTimeEpoch).toBe(1_700_000_000)
    expect(result.endTimeEpoch).toBe(1_700_003_600)
  })

  it('never exposes stations/ids/category_id/timestamp_deleted (not part of ComparableDisruption)', () => {
    const result = normalizeLegacyDisruption(legacyFixture())
    expect(result).not.toHaveProperty('stations')
    expect(result).not.toHaveProperty('ids')
    expect(result).not.toHaveProperty('category_id')
    expect(result).not.toHaveProperty('timestamp_deleted')
  })
})

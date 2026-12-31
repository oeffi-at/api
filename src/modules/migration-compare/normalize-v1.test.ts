// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { normalizeV1Disruption } from './normalize-v1.js'
import type { V1Disruption } from './normalize-v1.js'

function v1Fixture(overrides: Partial<V1Disruption> = {}): V1Disruption {
  return {
    kind: 'disruption',
    category: { title: 'Störung' },
    title: '  U1 Sperre  ',
    status: 'active',
    start_time: '2023-11-14T22:13:20.000Z',
    end_time: '2023-11-14T23:13:20.000Z',
    impacts: [{ line: 'U1' }, { line: 'U1' }, { line: 'U3' }, { line: null }],
    ...overrides,
  }
}

describe('normalizeV1Disruption', () => {
  it('trims the title and dedupes/sorts line names from impacts, dropping nulls', () => {
    const result = normalizeV1Disruption(v1Fixture())
    expect(result.title).toBe('U1 Sperre')
    expect(result.lineNames).toEqual(['U1', 'U3'])
  })

  it('converts ISO timestamps to epoch seconds matching the legacy unix format', () => {
    const result = normalizeV1Disruption(v1Fixture())
    expect(result.startTimeEpoch).toBe(1_700_000_000)
    expect(result.endTimeEpoch).toBe(1_700_003_600)
  })

  it('maps status to deleted and category.title to categoryTitle', () => {
    const result = normalizeV1Disruption(v1Fixture({ status: 'deleted' }))
    expect(result.deleted).toBe(true)
    expect(result.categoryTitle).toBe('Störung')
  })

  it('handles null timestamps', () => {
    const result = normalizeV1Disruption(v1Fixture({ start_time: null, end_time: null }))
    expect(result.startTimeEpoch).toBeNull()
    expect(result.endTimeEpoch).toBeNull()
  })
})

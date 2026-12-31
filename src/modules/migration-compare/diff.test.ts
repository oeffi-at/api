// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { buildComparisonReport } from './diff.js'
import type { ComparableDisruption } from './comparable-disruption.js'

function disruption(overrides: Partial<ComparableDisruption> = {}): ComparableDisruption {
  return {
    title: 'U1 Sperre',
    startTimeEpoch: 1_700_000_000,
    endTimeEpoch: 1_700_003_600,
    kind: 'disruption',
    categoryTitle: 'Störung',
    deleted: false,
    lineNames: ['U1'],
    ...overrides,
  }
}

describe('buildComparisonReport', () => {
  it('reports no field diffs for identical matched pairs', () => {
    const report = buildComparisonReport([disruption()], [disruption()])
    expect(report.matchedCount).toBe(1)
    expect(report.fieldDiffs).toEqual([])
  })

  it('reports a field diff when a scalar field differs on an otherwise-matched pair', () => {
    const report = buildComparisonReport(
      [disruption({ kind: 'disruption' })],
      [disruption({ kind: 'construction' })],
    )
    expect(report.matchedCount).toBe(1)
    expect(report.fieldDiffs).toEqual([
      { title: 'U1 Sperre', field: 'kind', legacy: 'disruption', v1: 'construction' },
    ])
  })

  it('reports a lineNames diff separately from scalar fields', () => {
    const report = buildComparisonReport(
      [disruption({ lineNames: ['U1', 'U3'] })],
      [disruption({ lineNames: ['U1'] })],
    )
    expect(report.fieldDiffs).toEqual([
      { title: 'U1 Sperre', field: 'lineNames', legacy: ['U1', 'U3'], v1: ['U1'] },
    ])
  })

  it('computes aggregate counts by kind and deleted status independently of matching', () => {
    const legacy = [
      disruption({ kind: 'disruption', deleted: false }),
      disruption({ kind: 'construction', deleted: true, title: 'other' }),
    ]
    const v1 = [disruption({ kind: 'disruption', deleted: false })]

    const report = buildComparisonReport(legacy, v1)
    expect(report.legacyAggregate).toEqual({
      total: 2,
      deleted: 1,
      active: 1,
      byKind: { disruption: 1, construction: 1 },
    })
    expect(report.v1Aggregate).toEqual({
      total: 1,
      deleted: 0,
      active: 1,
      byKind: { disruption: 1 },
    })
    expect(report.unmatchedLegacyCount).toBe(1)
    expect(report.unmatchedV1Count).toBe(0)
  })
})

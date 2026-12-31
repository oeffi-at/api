// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { computeMapRevision } from './map-revision.js'

describe('computeMapRevision', () => {
  const stopA = { name: 'Stop A', shortName: 'A', lat: 48.2, lon: 16.3, lineNames: ['U1', 'U3'] }
  const stopB = { name: 'Stop B', shortName: 'B', lat: 48.21, lon: 16.31, lineNames: ['21'] }
  const baseStops = [stopA, stopB]
  const lineU1 = {
    lineName: 'U1',
    path: [
      [16, 48],
      [16.01, 48.01],
    ] as [number, number][],
  }
  const line21 = {
    lineName: '21',
    path: [
      [16.1, 48.1],
      [16.11, 48.11],
    ] as [number, number][],
  }
  const baseLines = [lineU1, line21]

  it('is deterministic for identical input', () => {
    expect(computeMapRevision(baseStops, baseLines)).toBe(computeMapRevision(baseStops, baseLines))
  })

  it('is unaffected by the order of the incoming stops array', () => {
    expect(computeMapRevision(baseStops, baseLines)).toBe(
      computeMapRevision([...baseStops].reverse(), baseLines),
    )
  })

  it('is unaffected by the order of the incoming lineGeometries array', () => {
    expect(computeMapRevision(baseStops, baseLines)).toBe(
      computeMapRevision(baseStops, [...baseLines].reverse()),
    )
  })

  it('is unaffected by external_id (WFS OBJECTID) churn — the bug this file fixes', () => {
    // computeMapRevision's parameter type has no externalId field at all,
    // but the real caller's objects (RawStopEntry) carry one at runtime —
    // proving it has zero effect even though it is present on the object.
    const withOldIds = baseStops.map((s, i) => ({ ...s, externalId: `old-${i}` }))
    const withNewIds = baseStops.map((s, i) => ({ ...s, externalId: `new-${i}` }))
    expect(computeMapRevision(withOldIds, baseLines)).toBe(
      computeMapRevision(withNewIds, baseLines),
    )
  })

  it("is unaffected by a single stop's lineNames order", () => {
    const reordered = [{ ...stopA, lineNames: [...stopA.lineNames].reverse() }, stopB]
    expect(computeMapRevision(baseStops, baseLines)).toBe(computeMapRevision(reordered, baseLines))
  })

  it('changes when a stop name changes', () => {
    const changed = [{ ...stopA, name: 'Renamed' }, stopB]
    expect(computeMapRevision(baseStops, baseLines)).not.toBe(
      computeMapRevision(changed, baseLines),
    )
  })

  it('changes when a stop shortName changes', () => {
    const changed = [{ ...stopA, shortName: 'AA' }, stopB]
    expect(computeMapRevision(baseStops, baseLines)).not.toBe(
      computeMapRevision(changed, baseLines),
    )
  })

  it('changes when a stop latitude changes', () => {
    const changed = [{ ...stopA, lat: 48.25 }, stopB]
    expect(computeMapRevision(baseStops, baseLines)).not.toBe(
      computeMapRevision(changed, baseLines),
    )
  })

  it('changes when a stop longitude changes', () => {
    const changed = [{ ...stopA, lon: 16.35 }, stopB]
    expect(computeMapRevision(baseStops, baseLines)).not.toBe(
      computeMapRevision(changed, baseLines),
    )
  })

  it("changes when a stop's served lines actually change (not just reorder)", () => {
    const changed = [{ ...stopA, lineNames: ['U1'] }, stopB]
    expect(computeMapRevision(baseStops, baseLines)).not.toBe(
      computeMapRevision(changed, baseLines),
    )
  })

  it('changes when a stop is added or removed', () => {
    expect(computeMapRevision(baseStops, baseLines)).not.toBe(
      computeMapRevision([stopA], baseLines),
    )
  })

  it("changes when a line's geometry path changes", () => {
    const changed = [
      {
        ...lineU1,
        path: [
          [16, 48],
          [16.02, 48.02],
        ] as [number, number][],
      },
      line21,
    ]
    expect(computeMapRevision(baseStops, baseLines)).not.toBe(
      computeMapRevision(baseStops, changed),
    )
  })

  it('changes when a line is added or removed', () => {
    expect(computeMapRevision(baseStops, baseLines)).not.toBe(
      computeMapRevision(baseStops, [lineU1]),
    )
  })
})

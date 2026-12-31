// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import {
  diffPrimaries,
  formatDriftMessage,
  isDriftSuspicious,
  summarizePrimaries,
} from './line-route-drift.js'
import type { LineRoutePlatformRow } from './line-route-builder.js'

let nextId = 1

function pattern(
  direction: string,
  patternId: string,
  stationIds: number[],
): LineRoutePlatformRow[] {
  return stationIds.map((stationId, index) => ({
    platformId: nextId++,
    stationId,
    stationName: `S${stationId}`,
    municipality: 'Wien',
    lat: 48.2,
    lon: 16.3,
    rbl: 1000 + stationId,
    direction,
    sortOrder: index,
    wlLineId: 1,
    patternId,
    platformLabel: null,
  }))
}

/** A main route 10–50 plus a longer, equally mirrored extension 10–80. */
function line(ids: {
  main: [string, string]
  extension: [string, string]
}): LineRoutePlatformRow[] {
  return [
    ...pattern('1', ids.main[0], [10, 20, 30, 40, 50]),
    ...pattern('2', ids.main[1], [50, 40, 30, 20, 10]),
    ...pattern('1', ids.extension[0], [10, 20, 30, 40, 50, 60, 70, 80]),
    ...pattern('2', ids.extension[1], [80, 70, 60, 50, 40, 30, 20, 10]),
  ]
}

const TODAY = line({ main: ['1', '2'], extension: ['17', '18'] })

describe('line-route drift check', () => {
  it('reports nothing for an unchanged data set', () => {
    const before = summarizePrimaries(new Map([['25', TODAY]]))
    const drift = diffPrimaries(before, summarizePrimaries(new Map([['25', TODAY]])))
    expect(drift).toMatchObject({
      directionsCompared: 2,
      endpointsChanged: 0,
      patternPairChanged: 0,
      mirroredToUnmirrored: 0,
      examples: [],
    })
    expect(isDriftSuspicious(drift)).toBe(false)
  })

  it('flags a renumbering that makes a mirrored special pattern the primary — the mirror check alone would not', () => {
    const renumbered = line({ main: ['17', '18'], extension: ['1', '2'] })
    const after = summarizePrimaries(new Map([['25', renumbered]]))
    // The documented limit: the wrong primary still passes the mirror check.
    expect([...after.get('25')!.values()].map((p) => p.basis)).toEqual([
      'lowest_pattern_id_mirrored',
      'lowest_pattern_id_mirrored',
    ])
    const drift = diffPrimaries(summarizePrimaries(new Map([['25', TODAY]])), after)
    expect(drift.endpointsChanged).toBe(2)
    expect(isDriftSuspicious(drift)).toBe(true)
    expect(formatDriftMessage(drift)).toContain('Nichts wurde automatisch korrigiert')
  })

  it('counts new PatternIDs for unchanged end points separately', () => {
    const renumbered = line({ main: ['3', '4'], extension: ['17', '18'] })
    const drift = diffPrimaries(
      summarizePrimaries(new Map([['25', TODAY]])),
      summarizePrimaries(new Map([['25', renumbered]])),
    )
    expect(drift).toMatchObject({ endpointsChanged: 0, patternPairChanged: 2 })
  })

  it('counts a switch from mirrored to unmirrored', () => {
    const broken = [...pattern('1', '1', [10, 20, 30, 40, 50]), ...pattern('2', '2', [90, 91, 92])]
    const drift = diffPrimaries(
      summarizePrimaries(new Map([['25', TODAY]])),
      summarizePrimaries(new Map([['25', broken]])),
    )
    expect(drift.mirroredToUnmirrored).toBe(2)
  })

  it('warns only above the thresholds', () => {
    const lines = new Map(Array.from({ length: 20 }, (_, i) => [`L${i}`, TODAY] as const))
    const oneChanged = new Map(lines)
    oneChanged.set('L0', line({ main: ['17', '18'], extension: ['1', '2'] }))
    const drift = diffPrimaries(summarizePrimaries(lines), summarizePrimaries(oneChanged))
    expect(drift.directionsCompared).toBe(40)
    expect(drift.endpointsChanged).toBe(2)
    expect(isDriftSuspicious(drift)).toBe(false)
  })

  it('counts added and removed lines without comparing them', () => {
    const drift = diffPrimaries(
      summarizePrimaries(new Map([['25', TODAY]])),
      summarizePrimaries(new Map([['26', TODAY]])),
    )
    expect(drift).toMatchObject({
      directionsCompared: 0,
      linesAdded: 1,
      linesRemoved: 1,
      addedLines: ['26'],
      removedLines: ['25'],
    })
  })

  it('warns when lines disappear, even with nothing left to compare', () => {
    const drift = diffPrimaries(
      summarizePrimaries(
        new Map([
          ['25', TODAY],
          ['71', TODAY],
        ]),
      ),
      summarizePrimaries(new Map()),
    )
    expect(drift).toMatchObject({ directionsCompared: 0, linesRemoved: 2 })
    expect(isDriftSuspicious(drift)).toBe(true)
    expect(formatDriftMessage(drift)).toContain('Linien entfallen: 2 (25, 71)')
  })

  it('does not warn about added lines alone, but reports them', () => {
    const drift = diffPrimaries(
      summarizePrimaries(new Map([['25', TODAY]])),
      summarizePrimaries(
        new Map([
          ['25', TODAY],
          ['71', TODAY],
        ]),
      ),
    )
    expect(drift.linesAdded).toBe(1)
    expect(isDriftSuspicious(drift)).toBe(false)
    expect(formatDriftMessage(drift)).toContain('neu: 1 (71)')
  })

  it('warns when a directed direction disappears from a line that still exists', () => {
    const oneWay = pattern('1', '1', [10, 20, 30, 40, 50])
    const drift = diffPrimaries(
      summarizePrimaries(new Map([['25', TODAY]])),
      summarizePrimaries(new Map([['25', oneWay]])),
    )
    expect(drift).toMatchObject({ directionsCompared: 1, directionsRemoved: 1 })
    expect(drift.examples).toContainEqual(
      expect.objectContaining({ direction: '2', after: 'entfallen' }),
    )
    expect(isDriftSuspicious(drift)).toBe(true)
  })
})

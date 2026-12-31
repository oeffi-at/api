// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { classifyLocationScope } from './location-scope.js'
import type { ResolvedRbl } from './location-scope.js'

const karlsplatzH: ResolvedRbl = { stationId: 100, name: 'Karlsplatz', direction: 'H' }
const karlsplatzR: ResolvedRbl = { stationId: 100, name: 'Karlsplatz', direction: 'R' }
const stephansplatzH: ResolvedRbl = { stationId: 200, name: 'Stephansplatz', direction: 'H' }

describe('classifyLocationScope', () => {
  it('is "line" when the feed names no relatedStops at all — a genuinely line-wide message', () => {
    expect(classifyLocationScope([], [])).toEqual({ locationScope: 'line', affectedStations: [] })
  })

  it('is "unresolved" when relatedStops are named but none map to a current monitor_platforms row', () => {
    expect(classifyLocationScope([4639, 4936], [])).toEqual({
      locationScope: 'unresolved',
      affectedStations: [],
    })
  })

  it('is "stations" with one entry when a single RBL resolves', () => {
    expect(classifyLocationScope([1321], [karlsplatzH])).toEqual({
      locationScope: 'stations',
      affectedStations: [{ stationId: 100, name: 'Karlsplatz', directions: ['H'] }],
    })
  })

  it('unions directions when multiple resolved platforms belong to the same station', () => {
    const result = classifyLocationScope([1321, 1322], [karlsplatzH, karlsplatzR])
    expect(result.locationScope).toBe('stations')
    expect(result.affectedStations).toHaveLength(1)
    expect(result.affectedStations[0]?.directions.sort()).toEqual(['H', 'R'])
  })

  it('never assumes a station is affected in a direction its own resolved platform did not carry', () => {
    // Only the H-direction platform's RBL was named — the station must not
    // come back marked as affected in R too.
    const result = classifyLocationScope([1321], [karlsplatzH])
    expect(result.affectedStations[0]?.directions).toEqual(['H'])
  })

  it('lists each genuinely distinct resolved station separately, never inferring anything between them', () => {
    // Two named, non-adjacent stations resolve independently — no
    // synthesized station in between, because there is nothing here that
    // could produce one: the function only ever emits what `resolved`
    // itself contains.
    const result = classifyLocationScope([1321, 4639], [karlsplatzH, stephansplatzH])
    expect(result.locationScope).toBe('stations')
    expect(result.affectedStations.map((s) => s.stationId).sort()).toEqual([100, 200])
  })
})

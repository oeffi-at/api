// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { dedupeStops, deriveLocationPrecision } from './location-precision.js'
import type { StopLocation } from './location-precision.js'

const karlsplatz: StopLocation = { stopId: '1', name: 'Karlsplatz', lat: 48.19857, lon: 16.37121 }
const stephansplatz: StopLocation = {
  stopId: '2',
  name: 'Stephansplatz',
  lat: 48.208491,
  lon: 16.37208,
}

/**
 * Ported case-for-case from the legacy tests/DisruptionLocationsTest.php
 * (legacy system), adapted to the pure-function split
 * introduced in Phase 2 (dedupeStops + deriveLocationPrecision instead of
 * one in-place-mutating repository method).
 */
describe('dedupeStops', () => {
  it('deduplicates a disruption with two mapped platforms into two distinct stops', () => {
    const result = dedupeStops([karlsplatz, stephansplatz])

    expect(result).toHaveLength(2)
    expect(result.map((s) => s.name)).toEqual(['Karlsplatz', 'Stephansplatz'])
  })

  it('deduplicates repeated platforms resolving to the same stop', () => {
    const result = dedupeStops([karlsplatz, { ...karlsplatz }])

    expect(result).toHaveLength(1)
  })

  it('each stop carries stopId/name/lat/lon as real floats, never guessed strings', () => {
    const [stop] = dedupeStops([karlsplatz])

    expect(stop).toMatchObject({ stopId: '1', name: 'Karlsplatz' })
    expect(typeof stop?.lat).toBe('number')
    expect(typeof stop?.lon).toBe('number')
  })
})

describe('deriveLocationPrecision', () => {
  it('is "stop" when locations are known', () => {
    expect(deriveLocationPrecision([karlsplatz, stephansplatz], true)).toBe('stop')
  })

  it('is "stop" for a single mapped platform too', () => {
    expect(deriveLocationPrecision([karlsplatz], false)).toBe('stop')
  })

  it('never invents coordinates: falls back to "line" when only a line is known', () => {
    expect(deriveLocationPrecision([], true)).toBe('line')
  })

  it('never invents coordinates: falls back to "unknown" when neither stop nor line is known', () => {
    expect(deriveLocationPrecision([], false)).toBe('unknown')
  })
})

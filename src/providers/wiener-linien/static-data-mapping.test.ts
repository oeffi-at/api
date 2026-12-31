// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { checkWfsCompleteness, mapLinesWfs, mapStationsWfs } from './static-data-mapping.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const fixturesDir = path.join(__dirname, 'fixtures')

function loadFixture(name: string): unknown {
  return JSON.parse(readFileSync(path.join(fixturesDir, name), 'utf-8'))
}

/**
 * Fixtures are real sample features from a live fetch of both WFS feeds
 * during this task (data.wien.gv.at), trimmed down — not hand-invented —
 * specifically chosen to cover the comma-separator drift documented in
 * static-data-mapping.ts's module doc (LBEZEICHNUNG uses ", ", HLINIEN
 * uses a bare ",").
 */
describe('mapLinesWfs', () => {
  it('maps a single-name feature to one entry', () => {
    const entries = mapLinesWfs(loadFixture('wl_static_lines_wfs_sample.json'))
    expect(entries).not.toBeNull()
    const n6 = entries?.filter((e) => e.lineName === 'N6')
    expect(n6).toHaveLength(1)
    expect(n6?.[0]?.path).toHaveLength(4)
    expect(n6?.[0]?.path[0]).toEqual([16.38300171, 48.17495207])
  })

  it('splits a comma+space-separated multi-line feature into one entry per line, sharing the same path', () => {
    const entries = mapLinesWfs(loadFixture('wl_static_lines_wfs_sample.json'))
    const names = entries?.filter((e) => ['303', '306', '308'].includes(e.lineName))
    expect(names).toHaveLength(3)
    expect(names?.every((e) => e.path.length === 4)).toBe(true)
  })

  it('rejects a feed with no features array', () => {
    expect(mapLinesWfs({ type: 'FeatureCollection' })).toBeNull()
  })

  it('rejects a null feed', () => {
    expect(mapLinesWfs(null)).toBeNull()
  })

  it('skips a feature with a non-LineString geometry', () => {
    const entries = mapLinesWfs({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [16, 48] },
          properties: { LBEZEICHNUNG: 'X' },
        },
      ],
    })
    expect(entries).toEqual([])
  })

  it('skips a feature with a missing LBEZEICHNUNG', () => {
    const entries = mapLinesWfs({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: {
            type: 'LineString',
            coordinates: [
              [16, 48],
              [16.1, 48.1],
            ],
          },
          properties: {},
        },
      ],
    })
    expect(entries).toEqual([])
  })
})

describe('mapStationsWfs', () => {
  it('maps a stop with a single serving line (bare-comma HLINIEN with only one entry)', () => {
    const stops = mapStationsWfs(loadFixture('wl_static_stations_wfs_sample.json'))
    expect(stops).not.toBeNull()
    const bieglerweg = stops?.find((s) => s.name === 'Mauerbach Bieglerweg')
    expect(bieglerweg).toMatchObject({
      externalId: '16407429',
      shortName: 'Mauerbach Bieglerweg',
      lat: 48.24633223,
      lon: 16.1626098,
      lineNames: ['458'],
    })
  })

  it('splits a bare-comma (no space) HLINIEN list into separate line names', () => {
    const stops = mapStationsWfs(loadFixture('wl_static_stations_wfs_sample.json'))
    const druckerei = stops?.find((s) => s.name === 'Mauerbach Hauptstraße/Druckerei')
    expect(druckerei?.lineNames).toEqual(['450', '458'])
  })

  it('rejects a feed with no features array', () => {
    expect(mapStationsWfs({ type: 'FeatureCollection' })).toBeNull()
  })

  it('rejects a scalar feed', () => {
    expect(mapStationsWfs('not-an-object')).toBeNull()
  })

  it('skips a feature with a missing HTXT', () => {
    const stops = mapStationsWfs({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [16, 48] },
          properties: { OBJECTID: 1, HLINIEN: '1' },
        },
      ],
    })
    expect(stops).toEqual([])
  })

  it('defaults shortName to null when HTXTK is blank', () => {
    const stops = mapStationsWfs({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [16, 48] },
          properties: { OBJECTID: 1, HTXT: 'Test', HTXTK: '', HLINIEN: '' },
        },
      ],
    })
    expect(stops?.[0]).toMatchObject({ shortName: null, lineNames: [] })
  })
})

describe('checkWfsCompleteness', () => {
  const features = [{}, {}, {}]

  it('accepts a response whose metadata agrees with the delivered features (live shape)', () => {
    expect(
      checkWfsCompleteness({
        type: 'FeatureCollection',
        numberMatched: 3,
        numberReturned: 3,
        totalFeatures: 3,
        features,
      }),
    ).toEqual({ complete: true })
  })

  it('accepts a response without any metadata (the fields are optional)', () => {
    expect(checkWfsCompleteness({ type: 'FeatureCollection', features })).toEqual({
      complete: true,
    })
    expect(checkWfsCompleteness(loadFixture('wl_static_stations_wfs_sample.json')).complete).toBe(
      true,
    )
  })

  it('ignores a non-numeric totalFeatures ("unknown")', () => {
    expect(
      checkWfsCompleteness({ type: 'FeatureCollection', totalFeatures: 'unknown', features })
        .complete,
    ).toBe(true)
  })

  it('rejects a page of a larger result set', () => {
    const result = checkWfsCompleteness({
      type: 'FeatureCollection',
      numberMatched: 10407,
      numberReturned: 3,
      features,
    })
    expect(result.complete).toBe(false)
    expect(result.reason).toContain('numberMatched=10407')
  })

  it('rejects a response that delivers fewer features than it claims to return', () => {
    expect(
      checkWfsCompleteness({
        type: 'FeatureCollection',
        numberMatched: 10407,
        numberReturned: 10407,
        features,
      }).complete,
    ).toBe(false)
  })

  it('rejects fewer features than numberMatched or totalFeatures when numberReturned is absent', () => {
    expect(
      checkWfsCompleteness({ type: 'FeatureCollection', numberMatched: 5, features }).complete,
    ).toBe(false)
    expect(
      checkWfsCompleteness({ type: 'FeatureCollection', totalFeatures: 5, features }).complete,
    ).toBe(false)
  })

  it('leaves structural rejection to the mappers', () => {
    expect(checkWfsCompleteness(null).complete).toBe(true)
  })
})

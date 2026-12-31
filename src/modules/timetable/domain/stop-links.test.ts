// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { divaForStop, linkStops, parseDhid } from './stop-links.js'

describe('DHID → DIVA', () => {
  it('maps VOR stops onto the Wiener Linien DIVA series', () => {
    expect(parseDhid('at:49:1184:0:10')).toEqual({ region: '49', number: 1184 })
    expect(divaForStop('at:49:1184:0:10')).toBe(60201184)
    expect(divaForStop('at:43:3121:0:1')).toBe(60203121)
  })

  it('never maps stops outside the VOR area or without DHID', () => {
    expect(divaForStop('at:44:1184:0:1')).toBeNull()
    expect(divaForStop('de:09564:510:1:1')).toBeNull()
    expect(divaForStop('Pat:49:1349')).toBeNull()
  })
})

describe('linkStops', () => {
  const stations = [{ id: 60201184, diva: 60201184, lat: 48.2139, lon: 16.3623 }]
  const platforms = [
    { id: 1, stationId: 60201184, lineName: 'U2', lat: 48.2141, lon: 16.362 },
    { id: 2, stationId: 60201184, lineName: '1', lat: 48.21337, lon: 16.36276 },
    { id: 3, stationId: 60201184, lineName: 'U2', lat: 0, lon: 0 },
  ]

  it('links the platform of the same line nearby, else only the station', () => {
    const result = linkStops(
      [
        { stopId: 'at:49:1184:0:2', lat: 48.21409615, lon: 16.36199544, lines: new Set(['U2']) },
        { stopId: 'at:49:1184:0:10', lat: 48.21336586, lon: 16.362759, lines: new Set(['43']) },
      ],
      stations,
      platforms,
      { linkPlatforms: true },
    )

    expect(result.links).toEqual([
      expect.objectContaining({ stopId: 'at:49:1184:0:2', platformId: 1, method: 'dhid+platform' }),
      expect.objectContaining({ stopId: 'at:49:1184:0:10', platformId: null, method: 'dhid' }),
    ])
  })

  it('reports why a stop stays unlinked', () => {
    const result = linkStops(
      [
        { stopId: 'at:49:9999:0:1', lat: 48.2, lon: 16.3, lines: new Set() },
        { stopId: 'at:44:1184:0:1', lat: 48.3, lon: 14.3, lines: new Set() },
        { stopId: 'at:49:1184:0:1', lat: 48.3, lon: 16.5, lines: new Set() },
        { stopId: 'stop-7', lat: 48.2, lon: 16.3, lines: new Set() },
      ],
      stations,
      platforms,
      { linkPlatforms: false },
    )

    expect(result.links).toEqual([])
    expect(result.unlinked.map((u) => u.reason)).toEqual([
      'no_station',
      'outside_vor',
      'too_far',
      'no_dhid',
    ])
  })
})

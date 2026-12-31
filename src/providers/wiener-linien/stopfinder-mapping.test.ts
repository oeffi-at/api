// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { mapStopFinderResponse } from './stopfinder-mapping.js'

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf-8')) as unknown

describe('mapStopFinderResponse', () => {
  it('maps a single stop given as object', () => {
    expect(mapStopFinderResponse(fixture('wl_stopfinder_single.json'))).toEqual([
      {
        kind: 'station',
        name: 'Stephansplatz',
        locality: 'Wien',
        diva: '60201320',
        lat: 48.208086,
        lon: 16.371607,
      },
    ])
  })

  it('maps an address without the municipality and double spaces', () => {
    expect(mapStopFinderResponse(fixture('wl_stopfinder_address.json'))).toEqual([
      {
        kind: 'address',
        name: 'Mariahilfer Straße 10',
        locality: 'Wien',
        diva: null,
        lat: 48.20138,
        lon: 16.359561,
      },
    ])
  })

  it('maps a list of stops and streets, best quality first', () => {
    const places = mapStopFinderResponse(fixture('wl_stopfinder_prater.json'))!
    expect(places).toHaveLength(10)
    expect(places[0]).toMatchObject({ kind: 'street', name: 'Prater', locality: 'Wien' })
    expect(places.filter((p) => p.kind === 'station').map((p) => p.name)).toEqual([
      'Praterkai',
      'Praterstern',
      'Praterbrücke',
    ])
    expect(places.some((p) => p.locality === 'St. Pölten')).toBe(true)
  })

  it('returns an empty list when nothing is found', () => {
    expect(mapStopFinderResponse(fixture('wl_stopfinder_none.json'))).toEqual([])
  })

  it('drops points without coordinates or of unknown kind', () => {
    const raw = {
      stopFinder: {
        points: [
          { name: 'Wien, A', anyType: 'poi', ref: { coords: '16.3,48.2' } },
          { name: 'Wien, B', anyType: 'street', ref: { place: 'Wien' } },
          { name: 'Wien, C', anyType: 'stop', ref: { place: 'Wien', coords: '16.3,48.2' } },
        ],
      },
    }
    expect(mapStopFinderResponse(raw)).toEqual([])
  })

  it('fails closed on an unexpected structure', () => {
    expect(mapStopFinderResponse({})).toBeNull()
    expect(mapStopFinderResponse({ stopFinder: { points: 'x' } })).toBeNull()
  })
})

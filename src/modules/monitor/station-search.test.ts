// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { normalizeStationSearchText, stationSearchWords } from './station-search.js'

describe('normalizeStationSearchText', () => {
  it('treats umlauts, spelled-out umlauts and ß alike', () => {
    expect(normalizeStationSearchText('Schönbrunn')).toBe('schonbrunn')
    expect(normalizeStationSearchText('Schoenbrunn')).toBe('schonbrunn')
    expect(normalizeStationSearchText('SCHÖNBRUNN')).toBe('schonbrunn')
    expect(normalizeStationSearchText('Aßmayergasse')).toBe('assmayergasse')
    expect(normalizeStationSearchText('Melkergründe')).toBe(
      normalizeStationSearchText('Melkergruende'),
    )
  })

  it('turns punctuation into single spaces', () => {
    expect(normalizeStationSearchText('  Baden  Josefspl. ')).toBe('baden josefspl')
    expect(normalizeStationSearchText('Groß-Enzersdorf')).toBe('gross enzersdorf')
    expect(normalizeStationSearchText('50%_')).toBe('50')
  })
})

describe('stationSearchWords', () => {
  it('splits into normalized words', () => {
    expect(stationSearchWords('Baden Josefsplatz')).toEqual(['baden', 'josefsplatz'])
  })

  it('is empty when nothing searchable remains', () => {
    expect(stationSearchWords(' -- ')).toEqual([])
  })
})

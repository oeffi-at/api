// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { OEBB_PROFILE, WIENER_LINIEN_PROFILE } from './feed-profiles.js'
import { candidateFeedUrls, timetableYear, timetableYearStart } from './feed-url.js'

describe('Wiener Linien profile', () => {
  it('uses the canonical Badner Bahn name and the WL modes', () => {
    const route = (shortName: string, routeType: number, agencyId = '04') => ({
      agencyId,
      shortName,
      routeType,
    })
    expect(WIENER_LINIEN_PROFILE.lineName(route('BB', 0, '03'), { shortName: null })).toBe('WLB')
    expect(WIENER_LINIEN_PROFILE.mode(route('BB', 0, '03'), { shortName: null })).toBe(
      'badner_bahn',
    )
    expect(WIENER_LINIEN_PROFILE.mode(route('U6', 1), { shortName: null })).toBe('u_bahn')
    expect(WIENER_LINIEN_PROFILE.mode(route('N25', 3), { shortName: null })).toBe('nightline')
    expect(WIENER_LINIEN_PROFILE.mode(route('13A', 3), { shortName: null })).toBe('bus')
    expect(WIENER_LINIEN_PROFILE.towards('Wien Hohe Warte')).toBe('Hohe Warte')
    expect(WIENER_LINIEN_PROFILE.towards('Baden Josefsplatz')).toBe('Baden Josefsplatz')
  })
})

describe('ÖBB profile', () => {
  it('shows line numbers for S-Bahn and regional trains, the category otherwise', () => {
    const route = (shortName: string, routeType = 2) => ({ agencyId: '01', shortName, routeType })
    expect(OEBB_PROFILE.lineName(route('S60'), { shortName: 'S 26046' })).toBe('S60')
    expect(OEBB_PROFILE.lineName(route('REX62'), { shortName: 'REX 9423' })).toBe('REX62')
    expect(OEBB_PROFILE.lineName(route('A11'), { shortName: 'RJX 162' })).toBe('RJX')
    expect(OEBB_PROFILE.mode(route('S60'), { shortName: 'S 26046' })).toBe('s_bahn')
    expect(OEBB_PROFILE.mode(route('A11'), { shortName: 'RJX 162' })).toBe('oebb')
    expect(OEBB_PROFILE.mode(route('SV300', 3), { shortName: null })).toBe('bus')
    expect(OEBB_PROFILE.trainNumber({ shortName: ' RJ  658 ' })).toBe('RJ 658')
  })
})

describe('timetable year and feed URLs', () => {
  it('starts on the second Sunday of December', () => {
    expect(timetableYearStart(2025)).toBe('2025-12-14')
    expect(timetableYearStart(2026)).toBe('2026-12-13')
    expect(timetableYear('2026-12-12')).toBe(2026)
    expect(timetableYear('2026-12-13')).toBe(2027)
  })

  it('tries the coming, the current and the previous year', () => {
    const template = 'https://x/GTFS_Fahrplan_{year}.zip'
    expect(candidateFeedUrls(template, '2026-06-01')).toEqual([
      'https://x/GTFS_Fahrplan_2026.zip',
      'https://x/GTFS_Fahrplan_2025.zip',
    ])
    expect(candidateFeedUrls(template, '2026-11-20')).toEqual([
      'https://x/GTFS_Fahrplan_2027.zip',
      'https://x/GTFS_Fahrplan_2026.zip',
      'https://x/GTFS_Fahrplan_2025.zip',
    ])
    expect(candidateFeedUrls('https://x/gtfs.zip', '2026-06-01')).toEqual(['https://x/gtfs.zip'])
  })
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { disruptionsForLeg } from './leg-disruptions.js'
import type { MatchableDisruption, MatchableLeg } from './leg-disruptions.js'

const leg: MatchableLeg = {
  line: 'U1',
  departure: '2026-12-21T08:58:00+01:00',
  arrival: '2026-12-21T09:07:00+01:00',
  boardingStationId: 1198,
  alightingStationId: 1095,
  intermediateStationIds: [1100, null, 1200],
}

function disruption(overrides: Partial<MatchableDisruption> = {}): MatchableDisruption {
  return {
    id: 'd',
    kind: 'disruption',
    is_campaign: false,
    elevator_notice: null,
    start_time: '2026-12-21T07:00:00.000Z',
    end_time: null,
    effective_end_time: null,
    impacts: [{ line: 'U1' }],
    location_scope: 'line',
    affected_stations: [],
    ...overrides,
  }
}

const match = (d: Partial<MatchableDisruption>) => disruptionsForLeg(leg, [disruption(d)])

describe('disruptionsForLeg', () => {
  it('matches a line-wide disruption of the same line', () => {
    expect(match({})).toEqual(['d'])
  })

  it('ignores other lines and campaigns', () => {
    expect(match({ impacts: [{ line: 'U4' }] })).toEqual([])
    expect(match({ impacts: [{ line: null }] })).toEqual([])
    expect(match({ is_campaign: true })).toEqual([])
  })

  it('matches a station-bound disruption only at a stop of the ride', () => {
    const at = (id: number) =>
      match({ location_scope: 'stations', affected_stations: [{ station_id: id }] })
    expect(at(1198)).toEqual(['d'])
    expect(at(1200)).toEqual(['d'])
    expect(at(1095)).toEqual(['d'])
    expect(at(4708)).toEqual([])
  })

  it('never matches an unresolved location', () => {
    expect(match({ location_scope: 'unresolved' })).toEqual([])
  })

  it('matches elevators only where you board or alight, never line-wide', () => {
    const elevator = (id: number) =>
      match({
        kind: 'elevator',
        elevator_notice: 'outage',
        start_time: '2027-03-01T00:00:00.000Z',
        location_scope: 'stations',
        affected_stations: [{ station_id: id }],
      })
    expect(elevator(1198)).toEqual(['d'])
    expect(elevator(1095)).toEqual(['d'])
    expect(elevator(1100)).toEqual([])
    expect(match({ kind: 'elevator', elevator_notice: 'outage' })).toEqual([])
  })

  it('uses the window of an elevator maintenance', () => {
    const maintenance = (start: string, end: string) =>
      match({
        kind: 'elevator',
        elevator_notice: 'maintenance',
        start_time: start,
        end_time: end,
        location_scope: 'stations',
        affected_stations: [{ station_id: 1198 }],
      })
    expect(maintenance('2026-12-21T06:00:00.000Z', '2026-12-21T10:00:00.000Z')).toEqual(['d'])
    expect(maintenance('2026-12-22T06:00:00.000Z', '2026-12-22T10:00:00.000Z')).toEqual([])
  })

  it('leaves out disruptions not in force during the ride', () => {
    // Ride 07:58–08:07 UTC.
    expect(match({ start_time: '2026-12-21T08:10:00.000Z' })).toEqual([])
    expect(match({ effective_end_time: '2026-12-21T07:50:00.000Z' })).toEqual([])
    expect(match({ start_time: '2026-12-21T08:05:00.000Z' })).toEqual(['d'])
    expect(match({ start_time: null, effective_end_time: '2026-12-21T08:00:00.000Z' })).toEqual([
      'd',
    ])
  })
})

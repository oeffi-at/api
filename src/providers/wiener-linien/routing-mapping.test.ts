// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { mapRoutingResponse } from './routing-mapping.js'
import type { TransitLeg, WalkLeg } from '../../modules/journeys/domain/journey.js'

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf-8'),
  ) as unknown
}

function journeysOf(name: string) {
  const result = mapRoutingResponse(fixture(name))
  if (result?.kind !== 'journeys')
    throw new Error(`expected journeys, got ${JSON.stringify(result)}`)
  return result.journeys
}

describe('mapRoutingResponse', () => {
  it('maps a direct U1 trip with times in Vienna time, platform and intermediate stops', () => {
    const [journey] = journeysOf('wl_routing_trip_direct.json')
    expect(journey).toBeDefined()
    expect(journey!.durationMinutes).toBe(9)
    expect(journey!.transfers).toBe(0)
    expect(journey!.legs).toHaveLength(1)
    const leg = journey!.legs[0] as TransitLeg
    expect(leg).toMatchObject({
      kind: 'transit',
      line: 'U1',
      mode: 'u_bahn',
      operator: 'wiener-linien',
      towards: 'Oberlaa',
    })
    expect(leg.from).toMatchObject({
      name: 'Wien Schwedenplatz',
      diva: '60201198',
      dhid: 'at:49:1198',
      platform: '2',
    })
    expect(leg.to.diva).toBe('60201095')
    expect(leg.departure).toEqual({ timePlanned: '2026-12-21T08:58:00+01:00', timeReal: null })
    expect(leg.arrival.timePlanned).toBe('2026-12-21T09:07:00+01:00')
    // stopSeq holds boarding + alighting stop plus the stops in between.
    expect(leg.intermediateStops.length).toBe(5)
    expect(leg.intermediateStops[0]!.place.diva).toMatch(/^602\d{5}$/)
    expect(leg.from.lat).toBeCloseTo(48.212, 2)
    expect(leg.from.lon).toBeCloseTo(16.378, 2)
  })

  it('never reports real-time when the leg does not flag it (rtTime is just a copy)', () => {
    for (const journey of journeysOf('wl_routing_trip_tram_sbahn.json')) {
      for (const leg of journey.legs) {
        expect(leg.departure.timeReal).toBeNull()
        expect(leg.arrival.timeReal).toBeNull()
      }
    }
  })

  it('maps a tram + S-Bahn trip with operators and a transfer', () => {
    const [journey] = journeysOf('wl_routing_trip_tram_sbahn.json')
    expect(journey!.transfers).toBe(1)
    const [tram, walk, train] = journey!.legs as [TransitLeg, WalkLeg, TransitLeg]
    // The transfer walk at St. Marx comes from `interchange` + `footpath` on the tram leg.
    expect(walk).toMatchObject({
      kind: 'walk',
      durationMinutes: 4,
      departure: { timePlanned: '2026-12-21T09:07:00+01:00', timeReal: null },
      arrival: { timePlanned: '2026-12-21T09:11:00+01:00', timeReal: null },
    })
    expect(walk.from).toEqual(tram.to)
    expect(walk.to).toEqual(train.from)
    expect(journey!.legs).toHaveLength(3)
    expect(tram).toMatchObject({ line: '18', mode: 'tram', operator: 'wiener-linien' })
    expect(tram.from.platform).toBe('J')
    expect(train).toMatchObject({
      line: 'S7',
      mode: 's_bahn',
      operator: 'oebb',
      towards: 'Flughafen Wien Bahnhof',
    })
  })

  it('maps a coordinate origin to a walk leg without a station', () => {
    const [journey] = journeysOf('wl_routing_trip_coord_origin.json')
    const walk = journey!.legs[0] as WalkLeg
    expect(walk.kind).toBe('walk')
    expect(walk.from.diva).toBeNull()
    expect(walk.from.dhid).toBeNull()
    expect(walk.to.diva).toBe('60201198')
    expect(walk.durationMinutes).toBeGreaterThan(0)
    // Walking does not count as a transfer: walk + U4 + walk + S40 = one transfer.
    expect(journey!.transfers).toBe(1)
    expect(journey!.legs.map((leg) => leg.kind)).toEqual(['walk', 'transit', 'walk', 'transit'])
    const last = journey!.legs.at(-1) as TransitLeg
    expect(last.to).toMatchObject({ diva: '60204848', dhid: 'at:43:4848', platform: '6C-D' })
    expect(last.towards).toBeTruthy()
  })

  it('falls back to the time until the next departure when the transfer has no duration', () => {
    const raw = fixture('wl_routing_trip_tram_sbahn.json') as {
      trips: Array<{ legs: Array<Record<string, unknown>> }>
    }
    delete raw.trips[0]!.legs[0]!.footpath
    const result = mapRoutingResponse(raw)
    if (result?.kind !== 'journeys') throw new Error('expected journeys')
    const walk = result.journeys[0]!.legs[1] as WalkLeg
    expect(walk.durationMinutes).toBe(7)
    expect(walk.arrival.timePlanned).toBe('2026-12-21T09:14:00+01:00')
  })

  it('adds no transfer walk to a leg without interchange', () => {
    const [journey] = journeysOf('wl_routing_trip_direct.json')
    expect(journey!.legs.every((leg) => leg.kind === 'transit')).toBe(true)
  })

  it('maps the course of rides and walks and the exit to the street', () => {
    const [journey] = journeysOf('wl_routing_trip_exit.json')
    const [ride, walk] = journey!.legs as [TransitLeg, WalkLeg]
    expect(ride.path!.length).toBeGreaterThan(20)
    expect(ride.path![0]).toEqual([16.392835, 48.219734])
    expect(walk.path![0]).toEqual([16.368859, 48.201261])
    // From platform level -5 through the Opernpassage; the path after the escalator has no name.
    expect(walk.exit).toEqual({
      street: 'Herbert-von-Karajan-Platz',
      lat: 48.202728,
      lon: 16.369451,
    })
  })

  it('takes the course and exit of a transfer walk from the ride before it', () => {
    const raw = fixture('wl_routing_trip_tram_sbahn.json') as {
      trips: Array<{ legs: Array<Record<string, unknown>> }>
    }
    const leg = raw.trips[0]!.legs[0]!
    leg.interchange = {
      type: '100',
      path: '16.400000,48.180000 16.400000,48.180000 16.401000,48.181000',
    }
    leg.turnInst = [
      { name: 'Fußweg', niveau: '1', coords: '16.400000,48.180000' },
      { name: 'Leberstraße', niveau: '0', coords: '16.401000,48.181000' },
    ]
    const result = mapRoutingResponse(raw)
    if (result?.kind !== 'journeys') throw new Error('expected journeys')
    const walk = result.journeys[0]!.legs[1] as WalkLeg
    expect(walk.path).toEqual([
      [16.4, 48.18],
      [16.401, 48.181],
    ])
    expect(walk.exit).toEqual({ street: 'Leberstraße', lat: 48.181, lon: 16.401 })
  })

  it('keeps the exit of the first station when the walk goes down again', () => {
    const raw = fixture('wl_routing_trip_exit.json') as {
      trips: Array<{ legs: Array<Record<string, unknown>> }>
    }
    const walkWith = (turnInst: unknown) => {
      raw.trips[0]!.legs[1]!.turnInst = turnInst
      const result = mapRoutingResponse(raw)
      if (result?.kind !== 'journeys') throw new Error('expected journeys')
      return (result.journeys[0]!.legs[1] as WalkLeg).exit
    }
    const down = { name: 'Fußweg', niveau: '-1', coords: '16.400000,48.180000' }
    const out = { name: 'Ballgasse', niveau: '0', coords: '16.401000,48.181000' }
    const unnamed = { ...out, name: 'Fußweg' }
    const later = { name: 'Kärntner Ring', niveau: '0', coords: '16.402000,48.182000' }
    const exit = { street: 'Ballgasse', lat: 48.181, lon: 16.401 }
    expect(walkWith([down, out, down])).toEqual(exit)
    expect(walkWith([down, out, down, later])).toEqual(exit)
    // A street name from a later exit does not belong to the first one.
    expect(walkWith([down, unnamed, down, later])).toBeNull()
  })

  it.each([
    ['Ramperstorffergasse', true],
    ['Treppelweg', true],
    ['Passauer Platz', true],
    ['Fußweg', false],
    ['Rolltreppe aufwärts zur Ebene 0', false],
    ['Außentreppe aufwärts zur Ebene 0', false],
    ['Aufzug', false],
    ['Einstieg Straßenbahn', false],
    ['Rampe', false],
    ['Passage Stephansplatz', false],
    ['Opernpassage', false],
    ['Personentunnel Praterstern-Lassallestr.', false],
  ])('reads %s as a street: %s', (name, isStreet) => {
    const raw = fixture('wl_routing_trip_exit.json') as {
      trips: Array<{ legs: Array<Record<string, unknown>> }>
    }
    const coords = '16.400000,48.180000'
    raw.trips[0]!.legs[1]!.turnInst = [
      { name: '', niveau: '-1', coords },
      { name, niveau: '0', coords },
      { name: 'Ballgasse', niveau: '0', coords },
    ]
    const result = mapRoutingResponse(raw)
    if (result?.kind !== 'journeys') throw new Error('expected journeys')
    const { exit } = result.journeys[0]!.legs[1] as WalkLeg
    expect(exit?.street).toBe(isStreet ? name : 'Ballgasse')
  })

  it('has no exit when the walk starts at street level or no street is named', () => {
    const exitWith = (turnInst: unknown) => {
      const raw = fixture('wl_routing_trip_exit.json') as {
        trips: Array<{ legs: Array<Record<string, unknown>> }>
      }
      raw.trips[0]!.legs[1]!.turnInst = turnInst
      const result = mapRoutingResponse(raw)
      if (result?.kind !== 'journeys') throw new Error('expected journeys')
      return (result.journeys[0]!.legs[1] as WalkLeg).exit
    }
    const coords = '16.400000,48.180000'
    expect(exitWith([{ name: 'Ballgasse', niveau: '0', coords }])).toBeNull()
    expect(
      exitWith([
        { name: '', niveau: '-2', coords },
        { name: 'Fußweg', niveau: '0', coords },
      ]),
    ).toBeNull()
    expect(exitWith([{ name: 'Ballgasse', niveau: '-2', coords }])).toBeNull()
    // An underpass on a walk that starts at street level is not an exit.
    expect(
      exitWith([
        { name: 'Ballgasse', niveau: '0', coords },
        { name: 'Opernpassage', niveau: '-1', coords },
        { name: 'Kärntner Ring', niveau: '0', coords },
      ]),
    ).toBeNull()
    // An unknown level is not street level.
    for (const niveau of [undefined, 0, 'x', '']) {
      expect(
        exitWith([
          { name: '', niveau: '-2', coords },
          { name: 'Ballgasse', niveau, coords },
          { name: 'Ballgasse', niveau: '0', coords },
        ]),
      ).toBeNull()
    }
    expect(exitWith('unreadable')).toBeNull()
    expect(exitWith(undefined)).toBeNull()
  })

  it('leaves the course out when it is missing or unreadable, never the journey', () => {
    // This fixture was recorded without paths.
    expect(journeysOf('wl_routing_trip_direct.json')[0]!.legs[0]!.path).toBeNull()
    for (const path of ['16.4,48.18 kaputt', '16.4,48.18', '', 42]) {
      const raw = fixture('wl_routing_trip_exit.json') as {
        trips: Array<{ legs: Array<Record<string, unknown>> }>
      }
      raw.trips[0]!.legs[0]!.path = path
      const result = mapRoutingResponse(raw)
      if (result?.kind !== 'journeys') throw new Error('expected journeys')
      expect(result.journeys[0]!.legs[0]!.path).toBeNull()
    }
  })

  it('reports an unknown stop instead of an empty result', () => {
    expect(mapRoutingResponse(fixture('wl_routing_trip_stop_invalid.json'))).toEqual({
      kind: 'unknown_place',
    })
  })

  it('accepts a single trip and a single leg sent as objects instead of lists', () => {
    const raw = fixture('wl_routing_trip_direct.json') as { trips: unknown[] }
    const single = { ...raw, trips: { trip: raw.trips[0] } }
    const result = mapRoutingResponse(single)
    expect(result?.kind).toBe('journeys')
    if (result?.kind === 'journeys') expect(result.journeys).toHaveLength(1)
  })

  it('returns an empty list when there are no trips and no error message', () => {
    expect(mapRoutingResponse({ trips: null })).toEqual({ kind: 'journeys', journeys: [] })
  })

  it('fails closed on a broken structure', () => {
    expect(mapRoutingResponse('nope')).toBeNull()
    expect(
      mapRoutingResponse({ trips: [{ duration: '00:09', legs: [{ points: [] }] }] }),
    ).toBeNull()
    const raw = fixture('wl_routing_trip_direct.json') as {
      trips: Array<{ legs: Array<{ points: Array<{ dateTime: { time: string } }> }> }>
    }
    raw.trips[0]!.legs[0]!.points[0]!.dateTime.time = 'kaputt'
    expect(mapRoutingResponse(raw)).toBeNull()
  })

  it('maps the Badner Bahn name and a regional bus', () => {
    const raw = fixture('wl_routing_trip_direct.json') as {
      trips: Array<{ legs: Array<{ mode: Record<string, unknown> }> }>
    }
    const mode = raw.trips[0]!.legs[0]!.mode
    mode.number = 'LB'
    mode.product = 'Lokalbahn'
    mode.diva = { operator: 'Wiener Lokalbahnen GmbH' }
    const result = mapRoutingResponse(raw)
    expect(result?.kind).toBe('journeys')
    if (result?.kind !== 'journeys') return
    expect(result.journeys[0]!.legs[0]).toMatchObject({ line: 'WLB', mode: 'badner_bahn' })
  })
})

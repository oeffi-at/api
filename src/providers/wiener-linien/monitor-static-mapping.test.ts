// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  mapMonitorStaticBatch,
  parseMonitorLinesCsv,
  parseMonitorPlatformLabelsCsv,
  parseMonitorRoutePatternsCsv,
  parseMonitorStationsCsv,
  parseMonitorStopPointsCsv,
  toWlLineId,
} from './monitor-static-mapping.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const fixturesDir = path.join(__dirname, 'fixtures')

function loadFixture(name: string): string {
  return readFileSync(path.join(fixturesDir, name), 'utf-8')
}

const stationsCsv = loadFixture('wl_monitor_stations_sample.csv')
const stopsCsv = loadFixture('wl_monitor_stops_sample.csv')
const platformsCsv = loadFixture('wl_monitor_platforms_sample.csv')
const linesCsv = loadFixture('wl_monitor_lines_sample.csv')
const routesCsv = loadFixture('wl_monitor_routes_sample.csv')

describe('parseMonitorStationsCsv', () => {
  it('parses real haltestellen.csv rows (verified against a live fetch, 2026-09-19)', () => {
    const stations = parseMonitorStationsCsv(stationsCsv)
    expect(stations).toHaveLength(2)
    expect(stations[0]).toEqual({
      diva: 60200246,
      name: 'Parlament, U Volkstheater',
      municipality: 'Wien',
      lat: 48.2067808,
      lon: 16.3598574,
    })
  })

  it('rejects a truncated row instead of producing a station with NaN coordinates', () => {
    const truncated =
      'DIVA;PlatformText;Municipality;MunicipalityID;Longitude;Latitude\n60200246;Parlament;Wien;90001;16.3598574'
    expect(() => parseMonitorStationsCsv(truncated)).toThrow()
  })
})

describe('parseMonitorStopPointsCsv', () => {
  it('parses real haltepunkte.csv rows including the StopID', () => {
    const stopPoints = parseMonitorStopPointsCsv(stopsCsv)
    expect(stopPoints).toHaveLength(4)
    expect(stopPoints[0]).toEqual({
      stopId: '15',
      diva: 60200246,
      lat: 48.2068287,
      lon: 16.3600371,
    })
  })
})

describe('parseMonitorPlatformLabelsCsv', () => {
  it('maps StopID to Platform', () => {
    const labels = parseMonitorPlatformLabelsCsv(platformsCsv)
    expect(labels.get('220')).toBe('B')
    expect(labels.get('15')).toBeUndefined()
  })
})

describe('parseMonitorLinesCsv', () => {
  it('maps LineID to LineText', () => {
    const lines = parseMonitorLinesCsv(linesCsv)
    expect(lines.get('101')).toBe('1')
    expect(lines.get('102')).toBe('2')
  })

  it('canonicalises the Badner Bahn spelling LB to WLB (ADR-0048)', () => {
    const lines = parseMonitorLinesCsv(
      'LineID;LineText;SortingHelp;Realtime;MeansOfTransport\n399;LB;204;1;ptTramWLB\n',
    )
    expect(lines.get('399')).toBe('WLB')
  })
})

describe('parseMonitorRoutePatternsCsv', () => {
  it('parses real fahrwegverlaeufe.csv rows', () => {
    const patterns = parseMonitorRoutePatternsCsv(routesCsv)
    expect(patterns).toHaveLength(12)
    expect(patterns[0]).toEqual({
      lineId: '101',
      patternId: '171',
      stopSeqCount: 22,
      stopId: '220',
      direction: '1',
    })
  })

  it('accepts the documented route row shape without a Direction field', () => {
    const shortRoute = 'LineID;PatternID;StopSeqCount;StopID;Direction\n301;1;1;4134'
    expect(parseMonitorRoutePatternsCsv(shortRoute)).toEqual([
      {
        lineId: '301',
        patternId: '1',
        stopSeqCount: 1,
        stopId: '4134',
        direction: '',
      },
    ])
  })

  it('rejects route rows with unexpected extra columns', () => {
    const expandedRoute =
      'LineID;PatternID;StopSeqCount;StopID;Direction\n301;1;1;4134;H;unexpected'
    expect(() => parseMonitorRoutePatternsCsv(expandedRoute)).toThrow()
  })
})

describe('mapMonitorStaticBatch', () => {
  it('resolves each route-pattern row to its stop, station, line name and platform label', () => {
    const batch = mapMonitorStaticBatch(stationsCsv, stopsCsv, platformsCsv, linesCsv, routesCsv)
    expect(batch.stations).toHaveLength(2)

    const resolved = batch.platforms.find(
      (p) => p.rbl === 220 && p.lineId === '101' && p.direction === '1',
    )
    expect(resolved).toMatchObject({
      diva: 60200027,
      patternId: '171',
      lineName: '1',
      sortOrder: 22,
      platformLabel: 'B',
    })
  })

  it('preserves genuinely distinct positions of the same (stop, line, direction) instead of collapsing them', () => {
    // Real data: StopID 15 is visited by line "1" (LineID 101) direction 2
    // via multiple route patterns with StopSeqCount 21 and 19 — a real
    // branching/short-working case. Both positions are genuine, distinct
    // visits and must both survive, not collapse to a single "canonical"
    // one (that would silently discard a real stop/position — the bug the
    // review caught).
    const batch = mapMonitorStaticBatch(stationsCsv, stopsCsv, platformsCsv, linesCsv, routesCsv)
    const matches = batch.platforms.filter(
      (p) => p.rbl === 15 && p.lineId === '101' && p.direction === '2',
    )
    expect(matches.map((p) => p.sortOrder).sort((a, b) => a - b)).toEqual([19, 19, 21])
    expect(matches.every((p) => p.platformLabel === null)).toBe(true)
  })

  it('keeps identical positions from distinct route patterns separate', () => {
    // Fixture: patterns 42 and 50 both place StopID 15 (line "1", direction
    // 2) at StopSeqCount 19 — two patterns redundantly sharing the same
    // trunk position. They still belong to two independently ordered route
    // variants, so PatternID must keep both rows separate.
    const batch = mapMonitorStaticBatch(stationsCsv, stopsCsv, platformsCsv, linesCsv, routesCsv)
    const exactDuplicates = batch.platforms.filter(
      (p) => p.rbl === 15 && p.lineId === '101' && p.direction === '2' && p.sortOrder === 19,
    )
    expect(exactDuplicates.map((p) => p.patternId).sort()).toEqual(['42', '50'])
  })

  it('drops a route-pattern row whose StopID is not in the stop-points file', () => {
    const batch = mapMonitorStaticBatch(stationsCsv, stopsCsv, platformsCsv, linesCsv, routesCsv)
    expect(batch.platforms.find((p) => p.rbl === 8888888)).toBeUndefined()
  })

  it("drops a route-pattern row whose stop resolves but whose station (DIVA) isn't in the stations file", () => {
    const batch = mapMonitorStaticBatch(stationsCsv, stopsCsv, platformsCsv, linesCsv, routesCsv)
    expect(batch.platforms.find((p) => p.rbl === 9999999)).toBeUndefined()
  })

  it('falls back to a placeholder name for a line not in the lines file', () => {
    const batch = mapMonitorStaticBatch(stationsCsv, stopsCsv, platformsCsv, linesCsv, routesCsv)
    const unresolved = batch.platforms.find((p) => p.rbl === 220 && p.lineId === '999')
    expect(unresolved?.lineName).toBe('Linie 999')
  })

  it('does not choke on a LineID far outside int32 range (bigint column, see wl_line_id migration)', () => {
    const batch = mapMonitorStaticBatch(stationsCsv, stopsCsv, platformsCsv, linesCsv, routesCsv)
    const overflow = batch.platforms.find((p) => p.rbl === 220 && p.lineId === '9999999999')
    expect(overflow).toBeDefined()
    expect(overflow?.lineName).toBe('Linie 9999999999')
  })
})

describe('toWlLineId', () => {
  it('converts a real LineID string to a number', () => {
    expect(toWlLineId('101')).toBe(101)
  })

  it('handles a LineID far outside int32 range (see the bigint wl_line_id column)', () => {
    expect(toWlLineId('9999999999')).toBe(9999999999)
  })

  it('throws on a non-numeric LineID rather than persisting a made-up value', () => {
    expect(() => toWlLineId('not-a-number')).toThrow(/non-numeric LineID/)
  })
})

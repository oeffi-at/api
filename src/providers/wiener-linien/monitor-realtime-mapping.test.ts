// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { mapMonitorResponse } from './monitor-realtime-mapping.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const fixturesDir = path.join(__dirname, 'fixtures')

function loadFixture(name: string): unknown {
  return JSON.parse(readFileSync(path.join(fixturesDir, name), 'utf-8'))
}

describe('mapMonitorResponse', () => {
  it('maps a real captured response (RBL 2139, verified live 2026-08-17)', () => {
    const departures = mapMonitorResponse(loadFixture('wl_monitor_realtime_response.json'))
    expect(departures).toHaveLength(3)
    expect(departures?.[0]).toEqual({
      rbl: 2139,
      lineName: '77A',
      wlLineId: 477,
      towards: 'Rennweg S',
      barrierFree: true,
      airConditioned: true,
      countdown: 12,
      timePlanned: '2026-08-17T19:17:00.000+0200',
      timeReal: '2026-08-17T19:19:05.000+0200',
    })
  })

  it('treats a line without a departure list as a platform without departures (U6 Neue Donau, 2026-11-25)', () => {
    // Shape seen live while the platform towards Floridsdorf was closed:
    // `departures` is present but carries no `departure` array. One such
    // line must not turn the whole station into "monitor unreachable".
    const raw = {
      data: {
        monitors: [
          {
            locationStop: { properties: { attributes: { rbl: 4644 } } },
            lines: [{ name: 'U6', towards: 'Floridsdorf', barrierFree: true, departures: {} }],
          },
          {
            locationStop: { properties: { attributes: { rbl: 4647 } } },
            lines: [
              { name: 'U6', towards: 'Siebenhirten', barrierFree: true },
              {
                name: 'U6',
                towards: 'Siebenhirten',
                barrierFree: true,
                departures: { departure: {} },
              },
              {
                name: 'U6',
                towards: 'Siebenhirten',
                barrierFree: true,
                departures: {
                  departure: [
                    {
                      departureTime: { timePlanned: '2026-11-25T18:15:00.000+0100', countdown: 1 },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
      message: { value: 'OK', messageCode: 1 },
    }
    const departures = mapMonitorResponse(raw)
    expect(departures).toHaveLength(1)
    expect(departures?.[0]).toMatchObject({ rbl: 4647, lineName: 'U6', towards: 'Siebenhirten' })
  })

  it('leaves timeReal null when the API omits it (no real-time data for that departure)', () => {
    const raw = {
      data: {
        monitors: [
          {
            locationStop: { properties: { attributes: { rbl: 1 } } },
            lines: [
              {
                name: 'U1',
                towards: 'Leopoldau',
                barrierFree: true,
                departures: {
                  departure: [
                    {
                      departureTime: { timePlanned: '2026-01-01T00:00:00.000+0100', countdown: 5 },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    }
    const departures = mapMonitorResponse(raw)
    expect(departures?.[0]?.timeReal).toBeNull()
  })

  it('maps vehicle.cooling to airConditioned and leaves it null without vehicle data', () => {
    const departure = (vehicle?: unknown) => ({
      departureTime: { timePlanned: 't', countdown: 1 },
      ...(vehicle === undefined ? {} : { vehicle }),
    })
    const raw = {
      data: {
        monitors: [
          {
            locationStop: { properties: { attributes: { rbl: 1 } } },
            lines: [
              {
                name: '43',
                towards: 'Neuwaldegg',
                barrierFree: true,
                departures: {
                  departure: [
                    departure({ cooling: true }),
                    departure({ cooling: false }),
                    departure({}),
                    departure(),
                  ],
                },
              },
            ],
          },
        ],
      },
    }
    expect(mapMonitorResponse(raw)?.map((d) => d.airConditioned)).toEqual([true, false, null, null])
  })

  it('returns null for a structurally invalid response', () => {
    expect(mapMonitorResponse({ nope: true })).toBeNull()
    expect(mapMonitorResponse(null)).toBeNull()
    expect(mapMonitorResponse('not json')).toBeNull()
  })

  it('handles multiple monitors (one per requested RBL) in one response', () => {
    const raw = {
      data: {
        monitors: [
          {
            locationStop: { properties: { attributes: { rbl: 1 } } },
            lines: [
              {
                name: 'U3',
                towards: 'Simmering',
                barrierFree: true,
                departures: { departure: [{ departureTime: { timePlanned: 't1', countdown: 1 } }] },
              },
            ],
          },
          {
            locationStop: { properties: { attributes: { rbl: 2 } } },
            lines: [
              {
                name: 'U3',
                towards: 'Ottakring',
                barrierFree: true,
                departures: { departure: [{ departureTime: { timePlanned: 't2', countdown: 2 } }] },
              },
            ],
          },
        ],
      },
    }
    const departures = mapMonitorResponse(raw)
    expect(departures?.map((d) => d.rbl)).toEqual([1, 2])
  })

  it('canonicalises the line name and keeps a missing lineId as null (ADR-0048)', () => {
    const raw = {
      data: {
        monitors: [
          {
            locationStop: { properties: { attributes: { rbl: 1748 } } },
            lines: [
              {
                name: 'LB',
                towards: 'Wien Oper',
                barrierFree: true,
                departures: {
                  departure: [
                    {
                      departureTime: { timePlanned: '2026-11-25T17:32:00.000+0100', countdown: 3 },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    }
    expect(mapMonitorResponse(raw)?.[0]).toMatchObject({ lineName: 'WLB', wlLineId: null })
  })
})

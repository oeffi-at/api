// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { incidentFullTitle, incidentTitle, planIncidents, wlEventNumber } from './incidents.js'
import type { IncidentCandidate } from './incidents.js'

function row(
  id: number,
  title: string,
  lineNames: string[],
  start: string,
  overrides: Partial<IncidentCandidate> = {},
): IncidentCandidate {
  return {
    id,
    publicId: `p-${id}`,
    kind: 'disruption',
    isStopNotice: false,
    startTime: new Date(start),
    title,
    lineNames,
    firstSeenAt: new Date(new Date(start).getTime() + id * 1000),
    incidentId: null,
    ...overrides,
  }
}

const ids = (plan: ReturnType<typeof planIncidents>) =>
  plan.incidents.map((i) => i.members.map((m) => m.id))

describe('incidentTitle', () => {
  it.each([
    ['25, 26: Polizeieinsatz', ['25', '26'], 'Polizeieinsatz'],
    ['25: Polizeieinsatz', ['25'], 'Polizeieinsatz'],
    ['U4: Betriebsstörung', ['U4'], 'Betriebsstörung'],
    ['6, 18, 62:  Schadhaftes\nFahrzeug', ['62', '18', '6'], 'Schadhaftes Fahrzeug'],
    ['Info: Polizeieinsatz', ['25'], 'Info: Polizeieinsatz'],
    ['18: Polizeieinsatz', ['25'], '18: Polizeieinsatz'],
    ['Polizeieinsatz', ['25'], 'Polizeieinsatz'],
  ])('%s → %s', (title, lines, expected) => {
    expect(incidentTitle(title, lines)).toBe(expected)
  })

  it('builds the WL title format from the lines, sorted numerically', () => {
    expect(incidentFullTitle('Polizeieinsatz', ['26', '5', '25'])).toBe('5, 25, 26: Polizeieinsatz')
  })
})

// Live cases from the Wiener Linien feed, 18.–20.11.2026 (doc "Vorfälle mit
// mehreren Phasen", cases 1–8). Times UTC.
describe('planIncidents', () => {
  it('case 1/2: two phases of one line become one incident', () => {
    const plan = planIncidents([
      row(1, '62: Rettungseinsatz', ['62'], '2026-11-18T07:57:00Z'),
      row(2, '62: Rettungseinsatz', ['62'], '2026-11-18T07:57:00Z'),
    ])
    expect(ids(plan)).toEqual([[1, 2]])
    expect(plan.incidents[0]).toMatchObject({
      incidentId: null,
      publicId: 'p-1',
      title: 'Rettungseinsatz',
    })
  })

  it('case 3: three phases become one incident', () => {
    const plan = planIncidents(
      [1, 2, 3].map((id) =>
        row(id, '60A: Fremder Verkehrsunfall', ['60A'], '2026-11-18T09:21:00Z'),
      ),
    )
    expect(ids(plan)).toEqual([[1, 2, 3]])
  })

  it('case 4: two phases running side by side become one incident at once', () => {
    const plan = planIncidents([
      row(1, '57A: Demonstration', ['57A'], '2026-11-20T15:33:00Z'),
      row(2, '57A: Demonstration', ['57A'], '2026-11-20T15:33:00Z'),
    ])
    expect(ids(plan)).toEqual([[1, 2]])
  })

  it('case 5: a joint message and its per-line follow-ups become one incident', () => {
    const plan = planIncidents([
      row(1, '25, 26: Polizeieinsatz', ['25', '26'], '2026-11-20T16:23:00Z'),
      row(2, '25: Polizeieinsatz', ['25'], '2026-11-20T16:23:00Z'),
      row(3, '26: Polizeieinsatz', ['26'], '2026-11-20T16:23:00Z'),
    ])
    expect(ids(plan)).toEqual([[1, 2, 3]])
    expect(plan.incidents[0]!.title).toBe('Polizeieinsatz')
  })

  it('case 5: per-line follow-ups without the joint message are connected only by it', () => {
    const plan = planIncidents([
      row(2, '25: Polizeieinsatz', ['25'], '2026-11-20T16:23:00Z'),
      row(3, '26: Polizeieinsatz', ['26'], '2026-11-20T16:23:00Z'),
    ])
    expect(ids(plan)).toEqual([])
  })

  it('case 6: a single joint message stays without an incident', () => {
    expect(
      ids(
        planIncidents([row(1, '5, 12: Schadhaftes Fahrzeug', ['5', '12'], '2026-11-19T10:00:00Z')]),
      ),
    ).toEqual([])
  })

  it('case 7: a stop notice stays apart', () => {
    const plan = planIncidents([
      row(1, '25: Polizeieinsatz', ['25'], '2026-11-20T16:23:00Z'),
      row(2, 'Fahrtbehinderung\nwegen Polizeieinsatz', ['25'], '2026-11-20T16:24:39Z', {
        isStopNotice: true,
      }),
    ])
    expect(ids(plan)).toEqual([])
  })

  it('case 8 (not observed): same title, minute and line are taken as one incident', () => {
    const plan = planIncidents([
      row(1, 'U6: Rettungseinsatz', ['U6'], '2026-11-20T10:00:00Z'),
      row(2, 'U6: Rettungseinsatz', ['U6'], '2026-11-20T10:00:30Z'),
    ])
    expect(ids(plan)).toEqual([[1, 2]])
  })

  it.each([
    ['another start minute', { startTime: new Date('2026-11-20T16:24:00Z') }],
    ['another cause', { title: '25: Rettungseinsatz' }],
    ['no shared line', { title: '27: Polizeieinsatz', lineNames: ['27'] }],
    ['another kind', { kind: 'construction' }],
    ['no start time', { startTime: null }],
    ['no lines', { title: 'Polizeieinsatz', lineNames: [] }],
  ])('keeps apart a row with %s', (_label, overrides) => {
    const plan = planIncidents([
      row(1, '25: Polizeieinsatz', ['25'], '2026-11-20T16:23:00Z'),
      row(2, '25: Polizeieinsatz', ['25'], '2026-11-20T16:23:00Z', overrides),
    ])
    expect(ids(plan)).toEqual([])
  })

  it('keeps the oldest existing incident and lets the members of another one join', () => {
    const plan = planIncidents([
      row(1, '25, 26: Polizeieinsatz', ['25', '26'], '2026-11-20T16:23:00Z', { incidentId: 9 }),
      row(2, '25: Polizeieinsatz', ['25'], '2026-11-20T16:23:00Z', { incidentId: 9 }),
      row(3, '26: Polizeieinsatz', ['26'], '2026-11-20T16:23:00Z', { incidentId: 4 }),
    ])
    expect(plan.incidents).toHaveLength(1)
    expect(plan.incidents[0]!.incidentId).toBe(4)
  })

  it('detaches a row left alone, e.g. after its phase was folded away', () => {
    const plan = planIncidents([
      row(1, '12: Verkehrsunfall', ['12'], '2026-11-20T16:05:00Z', { incidentId: 3 }),
    ])
    expect(plan.incidents).toEqual([])
    expect(plan.detach.map((d) => d.id)).toEqual([1])
  })

  it('keeps separate incidents apart in one batch', () => {
    const plan = planIncidents([
      row(1, '12: Verkehrsunfall', ['12'], '2026-11-20T16:05:00Z'),
      row(2, '12: Verkehrsunfall', ['12'], '2026-11-20T16:05:00Z'),
      row(3, '71: Verkehrsunfall', ['71'], '2026-11-20T16:05:00Z'),
      row(4, '71: Verkehrsunfall', ['71'], '2026-11-20T16:05:00Z'),
    ])
    expect(ids(plan)).toEqual([
      [1, 2],
      [3, 4],
    ])
  })
})

// Nachtrag 2026-12-04: Einzelanalyse des 6-Monats-Exports (Bericht „Einzelanalyse 6 Monate“ vom 2026-12-04).
describe('incidentTitle aliases', () => {
  it.each([
    ['1, Badner Bahn: Verkehrsunfall', ['1', 'WLB'], 'Verkehrsunfall'],
    ['Badner Bahn: Verkehrsunfall', ['WLB'], 'Verkehrsunfall'],
    ['1, 18, 62, Badner Bahn: Signalstörung', ['1', '18', '62', 'LB'], 'Signalstörung'],
    ['64A, Rufbus N64: Zouvalgasse', ['64A', 'N64R'], 'Zouvalgasse'],
    ['Badner Bahn: Verkehrsunfall', ['62'], 'Badner Bahn: Verkehrsunfall'],
  ])('%s → %s', (title, lines, expected) => {
    expect(incidentTitle(title, lines)).toBe(expected)
  })
})

describe('wlEventNumber', () => {
  it.each([
    ['I20261120-0007', 'I20261120-0007'],
    ['I20261120-0007-F01', 'I20261120-0007'],
    ['R1212-142', null],
    ['I20261120', null],
    ['raw:42', null],
  ])('%s → %s', (id, expected) => {
    expect(wlEventNumber(id)).toBe(expected)
  })
})

describe('planIncidents with WL event numbers', () => {
  it('Badner Bahn: shared message and per-line messages form one incident (03.12.)', () => {
    const plan = planIncidents([
      row(1, '1: Verkehrsunfall', ['1'], '2026-12-03T16:00:00Z'),
      row(2, 'Badner Bahn: Verkehrsunfall', ['WLB'], '2026-12-03T16:00:00Z'),
      row(3, '1, Badner Bahn: Verkehrsunfall', ['1', 'WLB'], '2026-12-03T16:00:00Z'),
    ])
    expect(ids(plan)).toEqual([[1, 2, 3]])
  })

  it('per-line messages without a shared message are linked by the event number', () => {
    const at = '2026-11-20T15:35:00Z'
    const plan = planIncidents([
      row(1, '1: Demonstration', ['1'], at, { externalIds: ['I20261120-0007-F01'] }),
      row(2, 'D: Demonstration', ['D'], at, { externalIds: ['I20261120-0007-F02'] }),
      row(3, '71: Demonstration', ['71'], at, { externalIds: ['I20261120-0007-F03'] }),
    ])
    expect(ids(plan)).toEqual([[1, 2, 3]])
  })

  it('a follow-up that names the cause joins the first message; the newest wording is the title', () => {
    const plan = planIncidents([
      row(1, 'U2: Verspätungen', ['U2'], '2026-11-13T11:34:10Z', {
        externalIds: ['I20261113-0022'],
      }),
      row(2, 'U2: Schadhaftes Fahrzeug', ['U2'], '2026-11-13T11:34:50Z', {
        externalIds: ['I20261113-0022-F01'],
        firstSeenAt: new Date('2026-11-13T12:00:00Z'),
      }),
    ])
    expect(ids(plan)).toEqual([[1, 2]])
    expect(plan.incidents[0]).toMatchObject({
      publicId: 'p-1',
      title: 'Schadhaftes Fahrzeug',
      startTime: new Date('2026-11-13T11:34:10Z'),
    })
  })

  it('lines added later under the same number join, within twelve hours', () => {
    const plan = planIncidents([
      row(1, '60: Betriebsstörung', ['60'], '2026-11-26T11:00:00Z', {
        externalIds: ['I20261126-0049'],
      }),
      row(2, '52, 10: Betriebsstörung', ['52', '10'], '2026-11-26T13:45:00Z', {
        externalIds: ['I20261126-0049-F01'],
      }),
    ])
    expect(ids(plan)).toEqual([[1, 2]])
  })

  it('the same number more than twelve hours apart does not link', () => {
    const plan = planIncidents([
      row(1, '60: Betriebsstörung', ['60'], '2026-11-26T05:00:00Z', {
        externalIds: ['I20261126-0049'],
      }),
      row(2, '52: Betriebsstörung', ['52'], '2026-11-26T18:00:00Z', {
        externalIds: ['I20261126-0049-F01'],
      }),
    ])
    expect(ids(plan)).toEqual([])
  })

  it('stop notices and construction never join through the number', () => {
    const at = '2026-11-24T14:05:00Z'
    const plan = planIncidents([
      row(1, '9: Bauarbeiten', ['9'], at, {
        kind: 'construction',
        externalIds: ['I20261124-0034'],
      }),
      row(2, '9: Bauarbeiten', ['9'], at, {
        kind: 'construction',
        externalIds: ['I20261124-0034-F01'],
      }),
      row(3, '9: Polizeieinsatz', ['9'], at, {
        isStopNotice: true,
        externalIds: ['I20261124-0034-F02'],
      }),
    ])
    expect(ids(plan)).toEqual([])
  })

  it('stop-notice ids (R…) are not event numbers', () => {
    const at = '2026-11-25T08:21:41Z'
    const plan = planIncidents([
      row(1, '2: Verkehrsunfall', ['2'], at, { externalIds: ['R247-102'] }),
      row(2, '5: Verkehrsunfall', ['5'], at, { externalIds: ['R247-102'] }),
    ])
    expect(ids(plan)).toEqual([])
  })
})

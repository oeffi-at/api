// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import {
  MAX_RELATED,
  findRelated,
  isSameIncidentPhase,
  relate,
  relationWindow,
} from './related-disruptions.js'
import type { RelationSubject } from './related-disruptions.js'

const T = (iso: string) => new Date(iso)

function subject(overrides: Partial<RelationSubject> & { publicId: string }): RelationSubject {
  return {
    title: 'Veranstaltung',
    description: 'Veranstaltung',
    kind: 'disruption',
    isNews: false,
    status: 'active',
    startTime: T('2026-09-27T12:30:00Z'),
    firstSeenAt: T('2026-09-27T12:30:00Z'),
    deletedAt: null,
    effectiveEndTime: T('2026-09-27T21:59:59Z'),
    lastSeenAt: T('2026-09-27T20:00:00Z'),
    lineNames: ['18'],
    ...overrides,
  }
}

// Titles as imported on 2026-09-27 (local DB), line 18.
const SLOTS = subject({
  publicId: '18-veranstaltung-betrieb-ab-2026-09',
  title: 'Veranstaltung\nBetrieb ab Schlachthausgasse >',
  description: 'Veranstaltung\nBetrieb ab Schlachthausgasse >',
})
const WORDING = subject({
  publicId: '18-fahrtbehinderung-veranstaltung-2026-09',
  title: 'Fahrtbehinderung\nVeranstaltung',
  description: 'Fahrtbehinderung\nVeranstaltung',
  lineNames: ['18', '11A'],
  startTime: T('2026-09-27T12:36:13Z'),
})
const LINE_WIDE = subject({
  publicId: '18-18-veranstaltung-2026-09',
  title: '18: Veranstaltung',
  description: 'Linie 18: Nach einer Fahrtbehinderung kommt es zu unterschiedlichen Intervallen.',
  startTime: T('2026-09-27T12:47:00Z'),
  effectiveEndTime: T('2026-09-27T20:10:00Z'),
})
const NEWS = subject({
  publicId: '18-veranstaltung-2026-09',
  title: 'Veranstaltung',
  description: 'Wegen einer Veranstaltung im Ernst-Happel-Stadion …',
  isNews: true,
  startTime: T('2026-09-27T10:00:00Z'),
  effectiveEndTime: T('2026-09-27T23:00:00Z'),
})

describe('relate', () => {
  it('links the three line-18 event messages and the pre-announcement pairwise', () => {
    const all = [SLOTS, WORDING, LINE_WIDE, NEWS]
    for (const a of all) {
      for (const b of all) {
        if (a === b) continue
        expect(relate(a, b), `${a.publicId} ↔ ${b.publicId}`).toMatchObject({
          sharedLines: ['18'],
          sharedCauses: ['event'],
        })
      }
    }
  })

  it('is symmetric', () => {
    expect(relate(SLOTS, WORDING)).toEqual(relate(WORDING, SLOTS))
  })

  it('does not link different causes on the same line', () => {
    const rescue = subject({ publicId: 'r', title: 'Fahrtbehinderung\nwegen Rettungseinsatz' })
    expect(relate(rescue, SLOTS)).toBeNull()
  })

  it('does not link the same cause on disjoint lines', () => {
    expect(relate(SLOTS, subject({ publicId: 'x', lineNames: ['11A'] }))).toBeNull()
  })

  it('does not link without a recognised cause on both sides', () => {
    // A stop-display text: same start, title and line, yet no phase of one incident.
    const halt = (publicId: string) =>
      subject({
        publicId,
        title: 'Züge halten',
        description: 'in der Tokiostraße',
        isStopNotice: true,
      })
    expect(relate(halt('a'), halt('b'))).toBeNull()
    expect(relate(halt('a'), SLOTS)).toBeNull()
  })

  it('does not link across kinds', () => {
    expect(relate(SLOTS, subject({ publicId: 'e', kind: 'elevator' }))).toBeNull()
  })

  it('does not link disruptions whose time windows do not overlap', () => {
    const morning = subject({
      publicId: 'm',
      status: 'deleted',
      startTime: T('2026-09-27T06:00:00Z'),
      deletedAt: T('2026-09-27T08:00:00Z'),
    })
    expect(relate(morning, SLOTS)).toBeNull()
  })

  it('never links a disruption to itself', () => {
    expect(relate(SLOTS, { ...SLOTS })).toBeNull()
  })
})

describe('phases of one incident', () => {
  // U4, 2026-11-15: two messages for one incident, neither names a recognised cause.
  const START = T('2026-11-15T20:38:00Z')
  const first = subject({
    publicId: 'u4-betriebsstoerung-1',
    title: 'U4: Betriebsstörung',
    description: 'Die Linie U4 fährt derzeit zwischen den Stationen Schönbrunn und Hietzing nicht.',
    lineNames: ['U4'],
    startTime: START,
    status: 'deleted',
    deletedAt: T('2026-11-15T21:05:00Z'),
  })
  const second = subject({
    publicId: 'u4-betriebsstoerung-2',
    title: 'U4: Betriebsstörung',
    description: 'Linie U4: Nach einer Fahrtbehinderung kommt es zu unterschiedlichen Intervallen.',
    lineNames: ['U4'],
    startTime: T('2026-11-15T20:38:40Z'),
  })

  it('links same start minute, title and lines without a recognised cause', () => {
    expect(isSameIncidentPhase(first, second)).toBe(true)
    expect(relate(first, second)).toEqual({
      sharedLines: ['U4'],
      sharedCauses: [],
      relation: 'incident_phase',
    })
    expect(relate(second, first)).toEqual({
      sharedLines: ['U4'],
      sharedCauses: [],
      relation: 'incident_phase',
    })
  })

  it('still names the cause when the title has one', () => {
    const a = subject({
      publicId: 'a',
      title: '42: Falschparker',
      lineNames: ['42'],
      startTime: START,
    })
    const b = subject({
      publicId: 'b',
      title: '42: Falschparker',
      lineNames: ['42'],
      startTime: START,
    })
    expect(relate(a, b)).toEqual({
      sharedLines: ['42'],
      sharedCauses: ['obstruction'],
      relation: 'incident_phase',
    })
  })

  it('does not link a later incident with the same title on the same line', () => {
    const later = { ...second, publicId: 'later', startTime: T('2026-11-15T21:30:00Z') }
    expect(isSameIncidentPhase(first, later)).toBe(false)
    expect(relate(first, later)).toBeNull()
  })

  it('does not link a different title or different lines at the same start', () => {
    const otherTitle = { ...second, publicId: 'x', title: 'U4: Verspätungen' }
    const otherLines = { ...second, publicId: 'y', lineNames: ['U4', 'U6'] }
    expect(relate(first, otherTitle)).toBeNull()
    expect(isSameIncidentPhase(first, otherLines)).toBe(false)
    expect(relate(first, otherLines)).toBeNull()
  })

  it('needs a start time on both sides and at least one line', () => {
    expect(isSameIncidentPhase({ ...first, startTime: null }, { ...second, startTime: null })).toBe(
      false,
    )
    expect(isSameIncidentPhase({ ...first, lineNames: [] }, { ...second, lineNames: [] })).toBe(
      false,
    )
  })

  it('does not cross kinds', () => {
    expect(relate(first, { ...second, kind: 'construction' })).toBeNull()
  })

  it('leaves stop notices to their own grouping (ADR-0044)', () => {
    const notice = { ...second, publicId: 'n', isStopNotice: true }
    expect(isSameIncidentPhase(first, notice)).toBe(false)
    expect(relate(first, notice)).toBeNull()
  })
})

describe('relationWindow', () => {
  it('ends a concluded disruption at deleted_at', () => {
    const w = relationWindow(
      subject({ publicId: 'd', status: 'deleted', deletedAt: T('2026-09-27T13:00:00Z') }),
    )
    expect(w.to).toBe(T('2026-09-27T13:00:00Z').getTime())
  })

  it('stays open without a known effective end', () => {
    expect(relationWindow(subject({ publicId: 'o', effectiveEndTime: null })).to).toBe(Infinity)
  })

  it('extends past the announced end while the feed still reports it', () => {
    const w = relationWindow(
      subject({
        publicId: 'l',
        effectiveEndTime: T('2026-09-27T14:00:00Z'),
        lastSeenAt: T('2026-09-27T18:00:00Z'),
      }),
    )
    expect(w.to).toBe(T('2026-09-27T18:00:00Z').getTime())
  })

  it('starts at first_seen_at without a start time', () => {
    const w = relationWindow(
      subject({ publicId: 's', startTime: null, firstSeenAt: T('2026-09-27T09:00:00Z') }),
    )
    expect(w.from).toBe(T('2026-09-27T09:00:00Z').getTime())
  })
})

describe('findRelated', () => {
  it('lists only direct neighbours, newest start first', () => {
    const elevenA = subject({ publicId: '11a-veranstaltung', lineNames: ['11A'] })
    expect(findRelated(SLOTS, [LINE_WIDE, WORDING, NEWS, elevenA]).map((r) => r.publicId)).toEqual([
      LINE_WIDE.publicId,
      WORDING.publicId,
      NEWS.publicId,
    ])
    // 11A is linked to the mixed 18/11A message, not transitively to the rest.
    expect(findRelated(elevenA, [SLOTS, WORDING, LINE_WIDE]).map((r) => r.publicId)).toEqual([
      WORDING.publicId,
    ])
  })

  it(`returns at most ${MAX_RELATED}`, () => {
    const many = Array.from({ length: MAX_RELATED + 5 }, (_, i) =>
      subject({ publicId: `n-${String(i).padStart(2, '0')}`, description: `Veranstaltung ${i}` }),
    )
    expect(findRelated(SLOTS, many)).toHaveLength(MAX_RELATED)
  })

  it('lists active ones before concluded ones', () => {
    const ended = subject({
      publicId: 'ended',
      status: 'deleted',
      deletedAt: T('2026-09-27T19:00:00Z'),
      startTime: T('2026-09-27T18:00:00Z'),
    })
    expect(findRelated(SLOTS, [ended, NEWS]).map((r) => r.publicId)).toEqual([
      NEWS.publicId,
      'ended',
    ])
  })

  it('collapses word-identical repeats into the most relevant one, before the cut', () => {
    // 26E Donaufelder Straße: the same construction stop notice, re-issued daily.
    const construction = (i: number, status: 'active' | 'deleted') =>
      subject({
        publicId: `26e-baustelle-${i}`,
        kind: 'construction',
        title: 'Bauarbeiten',
        description: 'Wegen Bauarbeiten hält die Linie 26E 50 m weiter.',
        lineNames: ['26E'],
        status,
        startTime: T(`2026-09-${String(10 + i).padStart(2, '0')}T03:45:00Z`),
        deletedAt:
          status === 'deleted' ? T(`2026-09-${String(10 + i).padStart(2, '0')}T22:59:00Z`) : null,
        effectiveEndTime: null,
        isStopNotice: true,
      })
    const parent = subject({
      publicId: '26e-gleisbau',
      kind: 'construction',
      title: 'Bauarbeiten',
      description: 'Linie 26E: Gleisbauarbeiten.',
      lineNames: ['26E'],
      startTime: T('2026-09-01T03:00:00Z'),
      effectiveEndTime: null,
    })
    const repeats = [
      ...Array.from({ length: 12 }, (_, i) => construction(i, 'deleted')),
      construction(12, 'active'),
    ]
    const other = subject({
      publicId: '26e-baustelle-andere',
      kind: 'construction',
      title: 'Bauarbeiten',
      description: 'Wegen Bauarbeiten hält die Linie 26E in der Brünner Straße.',
      lineNames: ['26E'],
      startTime: T('2026-09-02T03:45:00Z'),
      effectiveEndTime: null,
      isStopNotice: true,
    })

    const related = findRelated(parent, [...repeats, other])

    expect(related.map((r) => [r.publicId, r.repeatCount])).toEqual([
      ['26e-baustelle-12', 13],
      ['26e-baustelle-andere', 1],
    ])
    expect(related[0]).toMatchObject({ isStopNotice: true, relation: 'shared_cause' })
  })

  it('reports how a link was made', () => {
    const phase = subject({
      publicId: 'u4-phase-2',
      title: 'U4: Betriebsstörung',
      description: 'Unterschiedliche Intervalle',
      lineNames: ['U4'],
    })
    const first = subject({
      publicId: 'u4-phase-1',
      title: 'U4: Betriebsstörung',
      description: 'Kein Betrieb',
      lineNames: ['U4'],
    })
    expect(findRelated(first, [phase])[0]?.relation).toBe('incident_phase')
    expect(findRelated(SLOTS, [NEWS])[0]?.relation).toBe('shared_cause')
  })
})

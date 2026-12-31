// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import type { RelationSubject } from './related-disruptions.js'
import { isStopNotice, mentionedLines, stopNoticeParent } from './stop-notice-groups.js'

const T = (iso: string) => new Date(iso)

function subject(overrides: Partial<RelationSubject> & { publicId: string }): RelationSubject {
  return {
    title: 'Rettungseinsatz',
    description: '',
    kind: 'disruption',
    isNews: false,
    status: 'active',
    startTime: T('2026-11-13T08:46:00Z'),
    firstSeenAt: T('2026-11-13T08:46:00Z'),
    deletedAt: null,
    effectiveEndTime: null,
    lastSeenAt: null,
    lineNames: ['12'],
    ...overrides,
  }
}

const NOTICE = subject({
  publicId: 'notice',
  title: 'Rettungseinsatz\nZüge halten Hannovergasse',
  startTime: T('2026-11-13T08:50:00Z'),
  isStopNotice: true,
})

describe('isStopNotice', () => {
  it('is Wiener Linien category 3 that is not news', () => {
    expect(isStopNotice({ providerId: 'wiener-linien', categoryId: 3, isNews: false })).toBe(true)
    expect(isStopNotice({ providerId: 'wiener-linien', categoryId: 2, isNews: false })).toBe(false)
    expect(isStopNotice({ providerId: 'wiener-linien', categoryId: 3, isNews: true })).toBe(false)
    expect(isStopNotice({ providerId: 'oebb', categoryId: 3, isNews: false })).toBe(false)
  })
})

describe('stopNoticeParent', () => {
  it('is the related disruption that started closest to the notice', () => {
    // Live case 2026-11-13, line 12: two separate rescue operations, 39 min apart.
    const first = subject({ publicId: '12-rettungseinsatz-a', title: '12: Rettungseinsatz' })
    const second = subject({
      publicId: '12-rettungseinsatz-b',
      title: '12: Rettungseinsatz',
      startTime: T('2026-11-13T09:25:00Z'),
    })
    expect(stopNoticeParent(NOTICE, [second, first])).toBe('12-rettungseinsatz-a')
    expect(
      stopNoticeParent({ ...NOTICE, startTime: T('2026-11-13T09:20:00Z') }, [first, second]),
    ).toBe('12-rettungseinsatz-b')
  })

  it('prefers a message over another stop notice', () => {
    const otherNotice = subject({ publicId: 'other-notice', isStopNotice: true })
    const message = subject({
      publicId: '12-rettungseinsatz',
      title: '12: Rettungseinsatz',
      startTime: T('2026-11-13T08:30:00Z'),
    })
    expect(stopNoticeParent(NOTICE, [otherNotice, message])).toBe('12-rettungseinsatz')
  })

  it('needs a relation — no shared line or no shared cause, no parent', () => {
    const otherLine = subject({ publicId: 'other-line', lineNames: ['49'] })
    const otherCause = subject({ publicId: 'other-cause', title: '12: Gleisschaden' })
    expect(stopNoticeParent(NOTICE, [otherLine, otherCause])).toBeNull()
  })

  it('does not link by proximity or similar text alone', () => {
    // "Busse halten …" names no cause: neither a nearby construction work
    // nor the same wording elsewhere makes it part of an event.
    const busStop = subject({
      publicId: 'busse-halten',
      title: 'Busse halten Salvatorianerplatz',
      lineNames: ['5B'],
      isStopNotice: true,
    })
    const works = subject({ publicId: 'works', title: '5B: Umleitung', lineNames: ['5B'] })
    const sameText = subject({ ...busStop, publicId: 'busse-halten-2' })
    expect(stopNoticeParent(busStop, [works, sameText])).toBeNull()
  })

  it('breaks a tie by the smaller public id', () => {
    const b = subject({ publicId: 'b', title: '12: Rettungseinsatz' })
    const a = subject({ publicId: 'a', title: '12: Rettungseinsatz' })
    expect(stopNoticeParent(NOTICE, [b, a])).toBe('a')
  })

  describe('notices without a message (Nachtrag 2026-12-02)', () => {
    // Live case 2026-12-02, line 27: an incident reported only on the displays.
    const first = subject({
      publicId: '27-fahrtbehinderung-stromstoerung',
      title: 'Fahrtbehinderung\nwegen Stromstörung',
      lineNames: ['27'],
      startTime: T('2026-12-02T13:58:59Z'),
      isStopNotice: true,
    })
    const second = subject({
      publicId: '27-stromstoerung-nordbruecke',
      title: 'Stromstörung\nBetrieb ab Nordbrücke',
      lineNames: ['27'],
      startTime: T('2026-12-02T13:59:30Z'),
      isStopNotice: true,
    })

    it('joins the later notice to the earlier one, which stands for itself', () => {
      expect(stopNoticeParent(second, [first])).toBe('27-fahrtbehinderung-stromstoerung')
      expect(stopNoticeParent(first, [second])).toBeNull()
    })

    it('picks the earliest notice, not one in between', () => {
      const third = subject({
        ...second,
        publicId: '27-stromstoerung-3',
        startTime: T('2026-12-02T14:05:00Z'),
      })
      expect(stopNoticeParent(third, [second, first])).toBe('27-fahrtbehinderung-stromstoerung')
    })

    it('needs a start at most ten minutes apart', () => {
      const late = { ...second, startTime: T('2026-12-02T14:10:00Z') }
      expect(stopNoticeParent(late, [first])).toBeNull()
    })

    it('needs a shared cause and line, and an active partner', () => {
      const otherCause = { ...first, title: 'Fahrtbehinderung\nwegen Rettungseinsatz' }
      const otherLine = { ...first, lineNames: ['26'] }
      const ended = {
        ...first,
        status: 'deleted' as const,
        deletedAt: T('2026-12-02T14:30:00Z'),
      }
      expect(stopNoticeParent(second, [otherCause])).toBeNull()
      expect(stopNoticeParent(second, [otherLine])).toBeNull()
      expect(stopNoticeParent(second, [ended])).toBeNull()
    })

    it('skips a notice that belongs to a message', () => {
      // The partner would point at the message; this notice must not
      // point at the partner instead. The message itself started too long
      // before this notice to relate to it.
      const message = subject({
        publicId: '27-stromstoerung',
        title: '27: Stromstörung',
        lineNames: ['27'],
        startTime: T('2026-12-02T12:00:00Z'),
        status: 'deleted',
        deletedAt: T('2026-12-02T13:59:00Z'),
      })
      expect(stopNoticeParent(first, [message])).toBe('27-stromstoerung')
      expect(stopNoticeParent(second, [first, message])).toBeNull()
    })
  })
})

describe('mentionedLines', () => {
  const known = new Set(['1', '6', '25', '26', '26E', '31', '5A', 'U6', 'D'])

  it('reads the lines named after "Linie(n)" and "Ersatzbus"', () => {
    expect(mentionedLines('Ersatzbus 26E\nhält Karl-Waldbrunner-Platz', known)).toEqual(['26E'])
    expect(mentionedLines('Linien 25 und 26\nBetrieb ab Josef-Baumann-Gasse', known)).toEqual([
      '25',
      '26',
    ])
    expect(
      mentionedLines('Gleisbauarbeiten\nZüge halten Quellenstraße 156 (Linie 6)', known),
    ).toEqual(['6'])
    expect(mentionedLines('Busse halten Pasettistraße (bei Linie 5A)', known)).toEqual(['5A'])
    expect(mentionedLines('Linie U6, D und 1 betroffen', known)).toEqual(['U6', 'D', '1'])
  })

  it('ignores house numbers, unknown names and texts without a mention', () => {
    expect(mentionedLines('Busse halten\nBessemerstraße 1-3', known)).toEqual([])
    expect(mentionedLines('Bhf. Hütteldorf\nÖBB-Ersatzbus für <80', known)).toEqual([])
    expect(mentionedLines('Linie 99 fährt nicht', known)).toEqual([])
    expect(mentionedLines('Ersatzbus\nhält Karl-Waldbrunner-Platz', known)).toEqual([])
  })

  it('names each line once, in order of first mention', () => {
    expect(mentionedLines('Linie 26E hält, Ersatzbus 26E und Linie 25', known)).toEqual([
      '26E',
      '25',
    ])
  })
})

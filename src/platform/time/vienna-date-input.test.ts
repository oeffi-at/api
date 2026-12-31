// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import {
  formatVienna,
  parseViennaDateInput,
  startOfViennaDay,
  viennaWallClockToDate,
} from './vienna-date-input.js'

// Sunday 27 September 2026, 10:15 in Vienna (CEST, UTC+2).
const NOW = new Date('2026-09-27T08:15:00Z')

function parse(input: string, now = NOW): string | null {
  return parseViennaDateInput(input, now)?.toISOString() ?? null
}

describe('parseViennaDateInput', () => {
  it('treats empty input as "not given"', () => {
    expect(parse('')).toBeNull()
    expect(parse('   ')).toBeNull()
  })

  it('reads "jetzt" as the reference instant', () => {
    expect(parse('jetzt')).toBe(NOW.toISOString())
    expect(parse('Sofort')).toBe(NOW.toISOString())
  })

  it('reads relative offsets', () => {
    expect(parse('+2h')).toBe('2026-09-27T10:15:00.000Z')
    expect(parse('+30min')).toBe('2026-09-27T08:45:00.000Z')
    expect(parse('+3d')).toBe('2026-09-30T08:15:00.000Z')
    expect(parse('+1w')).toBe('2026-10-04T08:15:00.000Z')
  })

  it('reads day words with and without a time, in Vienna time', () => {
    expect(parse('heute 18:00')).toBe('2026-09-27T16:00:00.000Z')
    expect(parse('morgen 6')).toBe('2026-09-28T04:00:00.000Z')
    expect(parse('morgen 6 Uhr')).toBe('2026-09-28T04:00:00.000Z')
    expect(parse('übermorgen')).toBe('2026-09-28T22:00:00.000Z')
  })

  it('reads German dates with optional year and time', () => {
    expect(parse('18.10.2026 14:30')).toBe('2026-10-18T12:30:00.000Z')
    expect(parse('18.10.26 14.30')).toBe('2026-10-18T12:30:00.000Z')
    expect(parse('18.10. 14:30')).toBe('2026-10-18T12:30:00.000Z')
    expect(parse('1.12.')).toBe('2026-11-30T23:00:00.000Z')
  })

  it('rolls a year-less date that has already passed over to next year', () => {
    expect(parse('1.9.')).toBe('2027-08-31T22:00:00.000Z')
    // Today itself stays today, even if the time is already past.
    expect(parse('27.9. 08:00')).toBe('2026-09-27T06:00:00.000Z')
  })

  it('accepts an ISO timestamp with offset', () => {
    expect(parse('2026-10-18T12:00:00+02:00')).toBe('2026-10-18T10:00:00.000Z')
  })

  it('rejects impossible dates, times and unknown formats with a German message', () => {
    expect(() => parse('31.2.2027')).toThrow('gibt es nicht')
    expect(() => parse('heute 25:00')).toThrow('Ungültige Uhrzeit')
    expect(() => parse('2026-10-18')).toThrow('Unbekanntes Datumsformat')
    expect(() => parse('nächste Woche')).toThrow('Unbekanntes Datumsformat')
  })

  it('keeps "morgen" on the right calendar day across a DST switch', () => {
    // Saturday 24 October 2026, 23:30 CEST — the clocks go back overnight.
    const beforeSwitch = new Date('2026-10-24T21:30:00Z')

    expect(parse('morgen 12:00', beforeSwitch)).toBe('2026-10-25T11:00:00.000Z')
  })
})

describe('viennaWallClockToDate', () => {
  it('uses the winter offset in winter and the summer offset in summer', () => {
    expect(
      viennaWallClockToDate({ year: 2027, month: 1, day: 15, hour: 12, minute: 0 }).toISOString(),
    ).toBe('2027-01-15T11:00:00.000Z')
    expect(
      viennaWallClockToDate({ year: 2027, month: 7, day: 15, hour: 12, minute: 0 }).toISOString(),
    ).toBe('2027-07-15T10:00:00.000Z')
  })

  it('picks the first occurrence of the doubled hour in autumn', () => {
    expect(
      viennaWallClockToDate({ year: 2026, month: 10, day: 25, hour: 2, minute: 30 }).toISOString(),
    ).toBe('2026-10-25T00:30:00.000Z')
  })

  it('moves a time inside the spring-forward gap past the gap', () => {
    // 02:30 does not exist on 28 March 2027; it becomes 03:30 CEST.
    expect(
      viennaWallClockToDate({ year: 2027, month: 3, day: 28, hour: 2, minute: 30 }).toISOString(),
    ).toBe('2027-03-28T01:30:00.000Z')
  })
})

describe('formatVienna', () => {
  it('formats with a German weekday in Vienna time', () => {
    expect(formatVienna(new Date('2026-10-18T12:30:00Z'))).toBe('So, 18.10.2026 14:30')
    expect(formatVienna(new Date('2027-01-06T23:30:00Z'))).toBe('Do, 07.01.2027 00:30')
  })
})

describe('startOfViennaDay', () => {
  it('returns local midnight of the offset day', () => {
    expect(startOfViennaDay(NOW, 1).toISOString()).toBe('2026-09-27T22:00:00.000Z')
  })
})

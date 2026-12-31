// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import {
  addDays,
  formatLocalIso,
  localDate,
  parseGtfsDate,
  parseGtfsTime,
  serviceDayStartMs,
  weekdayIndex,
} from './gtfs-time.js'

describe('parseGtfsTime', () => {
  it('reads times beyond 24:00', () => {
    expect(parseGtfsTime('08:05:00')).toBe(8 * 3600 + 300)
    expect(parseGtfsTime('25:10:00')).toBe(25 * 3600 + 600)
    expect(parseGtfsTime(' 7:00:30 ')).toBe(7 * 3600 + 30)
  })

  it('rejects malformed values', () => {
    expect(parseGtfsTime('')).toBeNull()
    expect(parseGtfsTime('08:61:00')).toBeNull()
    expect(parseGtfsTime('8.00')).toBeNull()
  })
})

describe('parseGtfsDate', () => {
  it('converts YYYYMMDD and rejects impossible dates', () => {
    expect(parseGtfsDate('20261212')).toBe('2026-12-12')
    expect(parseGtfsDate('20260230')).toBeNull()
    expect(parseGtfsDate('2026-12-12')).toBeNull()
  })
})

describe('serviceDayStartMs', () => {
  it('is local midnight on a normal day', () => {
    expect(new Date(serviceDayStartMs('2026-12-09')).toISOString()).toBe('2026-12-08T23:00:00.000Z')
  })

  it('is noon minus 12 hours on the day summer time starts, so 08:00 stays 08:00', () => {
    const start = serviceDayStartMs('2026-03-29')
    expect(new Date(start).toISOString()).toBe('2026-03-28T22:00:00.000Z')
    expect(formatLocalIso(start + 8 * 3_600_000)).toBe('2026-03-29T08:00:00+02:00')
  })

  it('is noon minus 12 hours on the day summer time ends', () => {
    const start = serviceDayStartMs('2026-10-25')
    expect(formatLocalIso(start + 8 * 3_600_000)).toBe('2026-10-25T08:00:00+01:00')
  })
})

describe('calendar helpers', () => {
  it('computes local dates, weekdays and offsets', () => {
    expect(localDate(Date.parse('2026-12-09T23:30:00Z'))).toBe('2026-12-10')
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(weekdayIndex('2026-12-14')).toBe(0)
    expect(weekdayIndex('2026-12-13')).toBe(6)
    expect(formatLocalIso(Date.parse('2026-07-01T10:00:00Z'))).toBe('2026-07-01T12:00:00+02:00')
  })
})

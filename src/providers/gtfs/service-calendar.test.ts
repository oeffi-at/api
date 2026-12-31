// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { activeServicesOn, calendarCoverage, datesBetween } from './service-calendar.js'

const patterns = [
  { serviceId: 'WD', weekdays: 0b0011111, startDate: '2026-12-01', endDate: '2026-12-31' },
  { serviceId: 'SU', weekdays: 0b1000000, startDate: '2026-12-01', endDate: '2026-12-31' },
]

describe('activeServicesOn', () => {
  it('applies the weekly pattern inside its date range', () => {
    expect(activeServicesOn('2026-12-09', patterns, [])).toEqual(new Set(['WD']))
    expect(activeServicesOn('2026-12-13', patterns, [])).toEqual(new Set(['SU']))
    expect(activeServicesOn('2027-01-04', patterns, [])).toEqual(new Set())
  })

  it('applies added and removed dates (holiday on a Tuesday)', () => {
    const exceptions = [
      { serviceId: 'WD', date: '2026-12-08', exceptionType: 2 as const },
      { serviceId: 'SU', date: '2026-12-08', exceptionType: 1 as const },
      { serviceId: 'X', date: '2026-12-08', exceptionType: 1 as const },
    ]
    expect(activeServicesOn('2026-12-08', patterns, exceptions)).toEqual(new Set(['SU', 'X']))
  })
})

describe('calendarCoverage', () => {
  it('spans patterns and added dates, ignores empty patterns', () => {
    expect(
      calendarCoverage(
        [
          ...patterns,
          { serviceId: 'NONE', weekdays: 0, startDate: '2020-01-01', endDate: '2030-01-01' },
        ],
        [{ serviceId: 'X', date: '2027-01-02', exceptionType: 1 }],
      ),
    ).toEqual({ validFrom: '2026-12-01', validTo: '2027-01-02' })
    expect(calendarCoverage([], [])).toBeNull()
  })

  it('lists dates inclusively', () => {
    expect(datesBetween('2026-12-30', '2027-01-01')).toEqual([
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
    ])
  })
})

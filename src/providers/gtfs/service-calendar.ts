// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { addDays, weekdayIndex } from './gtfs-time.js'

/**
 * Which GTFS services run on a given day (ADR-0055): the weekly pattern of
 * `calendar.txt` within its date range, then the exceptions of
 * `calendar_dates.txt` (1 = added, 2 = removed). A service may exist only in
 * `calendar_dates.txt`, as in both the Wiener Linien and the ÖBB feed.
 */

export interface ServicePattern {
  serviceId: string
  /** Bit 0 = Monday … bit 6 = Sunday. */
  weekdays: number
  startDate: string
  endDate: string
}

export interface ServiceException {
  serviceId: string
  date: string
  /** 1 = service added on this date, 2 = removed. */
  exceptionType: 1 | 2
}

export function activeServicesOn(
  date: string,
  patterns: readonly ServicePattern[],
  exceptionsOnDate: readonly ServiceException[],
): Set<string> {
  const bit = 1 << weekdayIndex(date)
  const active = new Set<string>()
  for (const pattern of patterns) {
    if (pattern.startDate <= date && date <= pattern.endDate && (pattern.weekdays & bit) !== 0) {
      active.add(pattern.serviceId)
    }
  }
  for (const exception of exceptionsOnDate) {
    if (exception.date !== date) {
      continue
    }
    if (exception.exceptionType === 1) {
      active.add(exception.serviceId)
    } else {
      active.delete(exception.serviceId)
    }
  }
  return active
}

/** First and last date on which any service can run, or `null` for an empty calendar. */
export function calendarCoverage(
  patterns: readonly ServicePattern[],
  exceptions: readonly ServiceException[],
): { validFrom: string; validTo: string } | null {
  let from: string | null = null
  let to: string | null = null
  const widen = (start: string, end: string) => {
    if (from === null || start < from) from = start
    if (to === null || end > to) to = end
  }
  for (const pattern of patterns) {
    if (pattern.weekdays !== 0) widen(pattern.startDate, pattern.endDate)
  }
  for (const exception of exceptions) {
    if (exception.exceptionType === 1) widen(exception.date, exception.date)
  }
  return from === null || to === null ? null : { validFrom: from, validTo: to }
}

/** Every date from `from` to `to`, inclusive. */
export function datesBetween(from: string, to: string): string[] {
  const dates: string[] = []
  for (let date = from; date <= to; date = addDays(date, 1)) {
    dates.push(date)
  }
  return dates
}

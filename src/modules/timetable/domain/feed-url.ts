// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { addDays } from '../../../providers/gtfs/gtfs-time.js'

/**
 * The Austrian timetable year starts on the second Sunday of December
 * (ÖBB: „jeweils beginnend vom zweiten Sonntag im Dezember“). The ÖBB file
 * `GTFS_Fahrplan_2026.zip` covers 14.12.2025–12.12.2026, so on 13.12.2026
 * the current timetable year is 2027.
 */
export function timetableYear(date: string): number {
  const year = Number(date.slice(0, 4))
  return date >= timetableYearStart(year) ? year + 1 : year
}

/** First day of timetable year `year + 1`, i.e. the second Sunday of December `year`. */
export function timetableYearStart(year: number): string {
  const first = `${year}-12-01`
  const weekday = new Date(`${first}T00:00:00Z`).getUTCDay()
  const firstSunday = addDays(first, (7 - weekday) % 7)
  return addDays(firstSunday, 7)
}

/**
 * Candidate URLs for a `{year}` template, most useful first: the coming
 * timetable year while the change is near (last 45 days), the current one,
 * then the previous one — the ÖBB file for a new year appears late (on
 * 13.12.2026 `GTFS_Fahrplan_2027.zip` was still missing). A template
 * without `{year}` is a single fixed URL.
 */
export function candidateFeedUrls(template: string, today: string): string[] {
  if (!template.includes('{year}')) return [template]
  const current = timetableYear(today)
  const years: number[] = []
  if (addDays(today, 45) >= timetableYearStart(current)) years.push(current + 1)
  years.push(current, current - 1)
  return years.map((year) => template.replaceAll('{year}', String(year)))
}

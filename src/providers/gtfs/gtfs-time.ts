// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Time arithmetic for GTFS schedules (ADR-0055).
 *
 * GTFS times are not wall-clock times: `25:10:00` is 01:10 on the morning
 * after the service day, and every time is measured from "noon minus 12h"
 * of the service day in the feed's time zone. On the two daylight-saving
 * days that reference point is 23:00 or 01:00 local time, not midnight, so
 * a trip at `08:00:00` still leaves at 08:00 local time. This module keeps
 * that rule in one place, as pure functions.
 */

export const TIMETABLE_TIME_ZONE = 'Europe/Vienna'

const SECONDS_PER_DAY = 86_400
const MS_PER_HOUR = 3_600_000

/** `HH:MM:SS` (hours may exceed 23) → seconds since the service day reference point; `null` when malformed. */
export function parseGtfsTime(value: string): number | null {
  const match = /^\s*(\d{1,3}):([0-5]\d):([0-5]\d)\s*$/.exec(value)
  if (!match) {
    return null
  }
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
}

/** `YYYYMMDD` → `YYYY-MM-DD`; `null` when malformed or not a real date. */
export function parseGtfsDate(value: string): string | null {
  const match = /^\s*(\d{4})(\d{2})(\d{2})\s*$/.exec(value)
  if (!match) {
    return null
  }
  const iso = `${match[1]}-${match[2]}-${match[3]}`
  const parsed = new Date(`${iso}T00:00:00Z`)
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso ? null : iso
}

const offsetFormatters = new Map<string, Intl.DateTimeFormat>()

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = offsetFormatters.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
    offsetFormatters.set(timeZone, formatter)
  }
  return formatter
}

interface LocalParts {
  date: string
  hour: number
  minute: number
  second: number
}

function localParts(instantMs: number, timeZone: string): LocalParts {
  const parts: Record<string, string> = {}
  for (const part of formatterFor(timeZone).formatToParts(new Date(instantMs))) {
    parts[part.type] = part.value
  }
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  }
}

/** Offset of `timeZone` from UTC at `instantMs`, in milliseconds (Vienna: +1 h or +2 h). */
export function zoneOffsetMs(instantMs: number, timeZone: string = TIMETABLE_TIME_ZONE): number {
  const local = localParts(instantMs, timeZone)
  const [y, m, d] = local.date.split('-').map(Number) as [number, number, number]
  const asUtc = Date.UTC(y, m - 1, d, local.hour, local.minute, local.second)
  return asUtc - (instantMs - (instantMs % 1000))
}

/** The GTFS reference point ("noon minus 12h") of service day `date` (`YYYY-MM-DD`), as epoch milliseconds. */
export function serviceDayStartMs(date: string, timeZone: string = TIMETABLE_TIME_ZONE): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number]
  const noonAsUtc = Date.UTC(y, m - 1, d, 12, 0, 0)
  // Noon is never inside a DST transition, so one correction is exact.
  const noon = noonAsUtc - zoneOffsetMs(noonAsUtc, timeZone)
  return noon - 12 * MS_PER_HOUR
}

/** The local calendar date (`YYYY-MM-DD`) of an instant in `timeZone`. */
export function localDate(instantMs: number, timeZone: string = TIMETABLE_TIME_ZONE): string {
  return localParts(instantMs, timeZone).date
}

/** `date` plus `days` calendar days (`YYYY-MM-DD`). */
export function addDays(date: string, days: number): string {
  const parsed = new Date(`${date}T00:00:00Z`)
  parsed.setUTCDate(parsed.getUTCDate() + days)
  return parsed.toISOString().slice(0, 10)
}

/** 0 = Monday … 6 = Sunday, the column order of `calendar.txt`. */
export function weekdayIndex(date: string): number {
  return (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7
}

/** ISO 8601 with the zone's offset, e.g. `2026-12-09T14:05:00+01:00`. */
export function formatLocalIso(instantMs: number, timeZone: string = TIMETABLE_TIME_ZONE): string {
  const local = localParts(instantMs, timeZone)
  const offsetMinutes = Math.round(zoneOffsetMs(instantMs, timeZone) / 60_000)
  const sign = offsetMinutes < 0 ? '-' : '+'
  const abs = Math.abs(offsetMinutes)
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    `${local.date}T${pad(local.hour)}:${pad(local.minute)}:${pad(local.second)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  )
}

export { SECONDS_PER_DAY }

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Human date/time input and output in Europe/Vienna for the interactive
 * maintenance CLI (platform/database/cli/oeffi-cli.ts) — so an editor types
 * "morgen 6" or "18.10. 14:30" instead of an ISO timestamp with offset.
 *
 * Wall-clock times are always Vienna time, independent of the host's own
 * time zone (`TZ` is not set on the server, and a plain `new Date(string)`
 * would silently use whatever it is). The conversion goes through
 * `Intl.DateTimeFormat`, so daylight-saving transitions are handled by the
 * runtime's tz database rather than by hand-coded offsets.
 */

export const VIENNA_TIME_ZONE = 'Europe/Vienna'

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

interface WallClock {
  year: number
  month: number
  day: number
  hour: number
  minute: number
}

const partsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: VIENNA_TIME_ZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
  weekday: 'short',
})

function viennaParts(date: Date): WallClock & { second: number; weekday: string } {
  const parts = Object.fromEntries(
    partsFormatter.formatToParts(date).map((part) => [part.type, part.value]),
  )
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: parts.weekday ?? '',
  }
}

/** Vienna's UTC offset at `instant`, in milliseconds. */
function viennaOffsetMs(instant: number): number {
  const p = viennaParts(new Date(instant))
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  return asUtc - Math.floor(instant / 1000) * 1000
}

/**
 * The instant at which Vienna's clocks show `wall`. For a time skipped by
 * the spring-forward gap (e.g. 02:30 on the last Sunday in March) this
 * yields the instant one hour later on the new clock; for the doubled hour
 * in autumn it picks the first (summer-time) occurrence.
 */
export function viennaWallClockToDate(wall: WallClock): Date {
  const naive = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute)
  // Vienna's offset one day either side of the wanted time — the two
  // offsets a DST switch on that day could be choosing between.
  const offsets = [viennaOffsetMs(naive - DAY_MS), viennaOffsetMs(naive + DAY_MS)]
  const matching = offsets
    .map((offset) => naive - offset)
    .filter((instant) => {
      const p = viennaParts(new Date(instant))
      return (
        p.year === wall.year &&
        p.month === wall.month &&
        p.day === wall.day &&
        p.hour === wall.hour &&
        p.minute === wall.minute
      )
    })
    .sort((a, b) => a - b)
  if (matching.length > 0) {
    return new Date(matching[0]!)
  }
  // Skipped by the spring-forward gap: read it on the pre-switch offset,
  // which lands the same distance past the gap on the new clock.
  return new Date(naive - Math.min(...offsets))
}

function isRealCalendarDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() + 1 === month && date.getUTCDate() === day
  )
}

function addViennaDays(now: Date, days: number): { year: number; month: number; day: number } {
  const today = viennaParts(now)
  // Calendar arithmetic on the date alone — a DST switch in between must
  // not shift "morgen" by an hour into the wrong day.
  const shifted = new Date(Date.UTC(today.year, today.month - 1, today.day + days))
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  }
}

const TIME = String.raw`(\d{1,2})(?:[:.](\d{2}))?(?:\s*uhr)?`
const RELATIVE = /^\+\s*(\d+)\s*(min|m|h|std|d|t|tag|tage|w|wo|woche|wochen)$/
const DAY_WORD = new RegExp(String.raw`^(heute|morgen|übermorgen)(?:\s+${TIME})?$`)
const DATE = new RegExp(String.raw`^(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})?(?:\s+${TIME})?$`)
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i

const DAY_OFFSETS: Record<string, number> = { heute: 0, morgen: 1, übermorgen: 2 }

const UNIT_MS: Record<string, number> = {
  min: MINUTE_MS,
  m: MINUTE_MS,
  h: HOUR_MS,
  std: HOUR_MS,
  d: DAY_MS,
  t: DAY_MS,
  tag: DAY_MS,
  tage: DAY_MS,
  w: 7 * DAY_MS,
  wo: 7 * DAY_MS,
  woche: 7 * DAY_MS,
  wochen: 7 * DAY_MS,
}

export const DATE_INPUT_HELP =
  'z. B. „jetzt“, „heute 18:00“, „morgen 6“, „18.10.“, „18.10. 14:30“, „18.10.2026 14:30“, „+2h“, „+3d“, „+1w“'

function parseTime(hourText: string | undefined, minuteText: string | undefined) {
  const hour = hourText === undefined ? 0 : Number(hourText)
  const minute = minuteText === undefined ? 0 : Number(minuteText)
  if (hour > 23 || minute > 59) {
    throw new Error(`Ungültige Uhrzeit. Erlaubt: ${DATE_INPUT_HELP}`)
  }
  return { hour, minute }
}

/**
 * Parses a human date/time in Vienna time. Returns `null` for empty input
 * (the caller decides what "empty" means — "sofort" or "unbegrenzt").
 * Throws an Error with a German, user-facing message for anything else it
 * cannot read unambiguously.
 *
 * A date without a year ("18.10.") means the next such date: this year, or
 * next year once that day has already passed. A date without a time means
 * 00:00 at the start of that day.
 */
export function parseViennaDateInput(raw: string, now: Date): Date | null {
  const input = raw.trim().toLowerCase().replace(/\s+/g, ' ')
  if (input === '') {
    return null
  }
  if (input === 'jetzt' || input === 'sofort') {
    return new Date(now)
  }

  const relative = RELATIVE.exec(input)
  if (relative) {
    return new Date(now.getTime() + Number(relative[1]) * UNIT_MS[relative[2]!]!)
  }

  const dayWord = DAY_WORD.exec(input)
  if (dayWord) {
    const date = addViennaDays(now, DAY_OFFSETS[dayWord[1]!]!)
    return viennaWallClockToDate({ ...date, ...parseTime(dayWord[2], dayWord[3]) })
  }

  const dateMatch = DATE.exec(input)
  if (dateMatch) {
    const day = Number(dateMatch[1])
    const month = Number(dateMatch[2])
    const today = viennaParts(now)
    let year: number
    if (dateMatch[3] !== undefined) {
      year = Number(dateMatch[3].length === 2 ? `20${dateMatch[3]}` : dateMatch[3])
    } else {
      year = today.year
      const isPastDay = month < today.month || (month === today.month && day < today.day)
      if (isPastDay) {
        year += 1
      }
    }
    if (!isRealCalendarDate(year, month, day)) {
      throw new Error(`Das Datum ${day}.${month}.${year} gibt es nicht.`)
    }
    return viennaWallClockToDate({ year, month, day, ...parseTime(dateMatch[4], dateMatch[5]) })
  }

  if (ISO_WITH_OFFSET.test(raw.trim())) {
    const parsed = new Date(raw.trim())
    if (!Number.isNaN(parsed.getTime())) {
      return parsed
    }
  }

  throw new Error(`Unbekanntes Datumsformat. Erlaubt: ${DATE_INPUT_HELP}`)
}

const WEEKDAYS: Record<string, string> = {
  Mon: 'Mo',
  Tue: 'Di',
  Wed: 'Mi',
  Thu: 'Do',
  Fri: 'Fr',
  Sat: 'Sa',
  Sun: 'So',
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** `Mi, 18.10.2026 14:30` in Vienna time. */
export function formatVienna(date: Date): string {
  const p = viennaParts(date)
  return `${WEEKDAYS[p.weekday] ?? p.weekday}, ${pad(p.day)}.${pad(p.month)}.${p.year} ${pad(p.hour)}:${pad(p.minute)}`
}

/** Start of the given Vienna calendar day offset from `now` (0 = today). */
export function startOfViennaDay(now: Date, dayOffset: number): Date {
  return viennaWallClockToDate({ ...addViennaDays(now, dayOffset), hour: 0, minute: 0 })
}

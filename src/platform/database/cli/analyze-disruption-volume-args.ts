// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

export interface AnalyzeDisruptionVolumeArgs {
  /** Local (Europe/Vienna) calendar month, resolved to `[from, to)` by the CLI. */
  month: { year: number; month: number } | undefined
  from: Date | undefined
  to: Date | undefined
  top: number
  /** Exact title: list the copies of that one disruption in the window. */
  title: string | undefined
  json: boolean
}

const KNOWN_FLAGS = new Set(['--month', '--from', '--to', '--top', '--title', '--json'])
const DEFAULT_TOP = 15
const MAX_TOP = 100

export function readFlag(argv: string[], flag: string): string | null | undefined {
  const index = argv.indexOf(flag)
  if (index === -1) {
    return undefined
  }
  const value = argv[index + 1]
  return value === undefined || value.startsWith('--') ? null : value
}

export function readDate(argv: string[], flag: string): Date | undefined {
  const raw = readFlag(argv, flag)
  if (raw === null) {
    throw new Error(`${flag} requires a date, for example ${flag} 2024-06-01`)
  }
  if (raw === undefined) {
    return undefined
  }
  const date = new Date(raw)
  if (!/^\d{4}-\d{2}-\d{2}/.test(raw) || Number.isNaN(date.getTime())) {
    throw new Error(`${flag} must be an ISO date, got "${raw}"`)
  }
  return date
}

/**
 * Read-only analysis: there is deliberately no --force. Unknown flags are
 * rejected so a mistyped or stray repair flag never looks as if it did
 * something. The window is either `--month YYYY-MM` (Vienna calendar month)
 * or `--from`/`--to` (`[from, to)`).
 */
export function parseAnalyzeDisruptionVolumeArgs(argv: string[]): AnalyzeDisruptionVolumeArgs {
  for (const arg of argv) {
    if (arg.startsWith('--') && !KNOWN_FLAGS.has(arg)) {
      throw new Error(
        `Unknown option ${arg} — this analysis is read-only (--month, --from, --to, --top, --title, --json)`,
      )
    }
  }

  const monthRaw = readFlag(argv, '--month')
  if (monthRaw === null) {
    throw new Error('--month requires a month, for example --month 2024-06')
  }
  let month: AnalyzeDisruptionVolumeArgs['month']
  if (monthRaw !== undefined) {
    const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(monthRaw)
    if (match === null) {
      throw new Error(`--month must look like YYYY-MM, got "${monthRaw}"`)
    }
    month = { year: Number(match[1]), month: Number(match[2]) }
  }

  const from = readDate(argv, '--from')
  const to = readDate(argv, '--to')

  if (month !== undefined && (from !== undefined || to !== undefined)) {
    throw new Error('use either --month or --from/--to, not both')
  }
  if (month === undefined && (from === undefined || to === undefined)) {
    throw new Error('give a window: --month YYYY-MM, or both --from and --to')
  }
  if (from !== undefined && to !== undefined && from.getTime() >= to.getTime()) {
    throw new Error('--from must be before --to')
  }

  const topRaw = readFlag(argv, '--top')
  if (topRaw === null) {
    throw new Error('--top requires a number, for example --top 20')
  }
  let top = DEFAULT_TOP
  if (topRaw !== undefined) {
    top = Number(topRaw)
    if (!Number.isInteger(top) || top < 1 || top > MAX_TOP) {
      throw new Error(`--top must be an integer between 1 and ${MAX_TOP}, got "${topRaw}"`)
    }
  }

  const title = readFlag(argv, '--title')
  if (title === null || title === '') {
    throw new Error(
      '--title requires the exact title, for example --title "Bauarbeiten Kein Betrieb"',
    )
  }

  return { month, from, to, top, title, json: argv.includes('--json') }
}

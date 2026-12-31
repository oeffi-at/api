// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { readDate, readFlag } from './analyze-disruption-volume-args.js'

export interface ReportLegacyWlIdDuplicatesArgs {
  /** Local (Europe/Vienna) calendar month, resolved to `[from, to)` by the CLI. */
  month: { year: number; month: number } | undefined
  from: Date | undefined
  to: Date | undefined
  /** Whole history, no window. */
  all: boolean
  top: number
  json: boolean
}

const KNOWN_FLAGS = new Set(['--month', '--from', '--to', '--all', '--top', '--json'])
const DEFAULT_TOP = 15
const MAX_TOP = 100

/**
 * Read-only report: there is deliberately no --force. Unknown flags are
 * rejected so a mistyped or stray repair flag never looks as if it did
 * something. The window (by the legacy row's `timestamp_created`) is one of
 * `--month YYYY-MM` (Vienna calendar month), `--from`/`--to` (`[from, to)`)
 * or `--all`.
 */
export function parseReportLegacyWlIdDuplicatesArgs(
  argv: string[],
): ReportLegacyWlIdDuplicatesArgs {
  for (const arg of argv) {
    if (arg.startsWith('--') && !KNOWN_FLAGS.has(arg)) {
      throw new Error(
        `Unknown option ${arg} — this report is read-only (--month, --from, --to, --all, --top, --json)`,
      )
    }
  }

  const monthRaw = readFlag(argv, '--month')
  if (monthRaw === null) {
    throw new Error('--month requires a month, for example --month 2024-06')
  }
  let month: ReportLegacyWlIdDuplicatesArgs['month']
  if (monthRaw !== undefined) {
    const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(monthRaw)
    if (match === null) {
      throw new Error(`--month must look like YYYY-MM, got "${monthRaw}"`)
    }
    month = { year: Number(match[1]), month: Number(match[2]) }
  }

  const from = readDate(argv, '--from')
  const to = readDate(argv, '--to')
  const all = argv.includes('--all')

  const windows = [month !== undefined, from !== undefined || to !== undefined, all].filter(Boolean)
  if (windows.length > 1) {
    throw new Error('use only one of --month, --from/--to or --all')
  }
  if (windows.length === 0) {
    throw new Error('give a window: --month YYYY-MM, --from and --to, or --all')
  }
  if ((from === undefined) !== (to === undefined)) {
    throw new Error('--from and --to belong together')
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

  return { month, from, to, all, top, json: argv.includes('--json') }
}

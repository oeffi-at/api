// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

export interface ReportContaminatedDisruptionsArgs {
  onlyPublicId: string | undefined
  since: Date | undefined
  json: boolean
}

const KNOWN_FLAGS = new Set(['--only', '--since', '--json'])

function readFlag(argv: string[], flag: string): string | null | undefined {
  const index = argv.indexOf(flag)
  if (index === -1) {
    return undefined
  }
  const value = argv[index + 1]
  return value === undefined || value.startsWith('--') ? null : value
}

/**
 * Read-only report: there is deliberately no --force. Unknown flags are
 * rejected so a mistyped `--forse` or a stray repair flag never looks as if
 * it did something.
 */
export function parseReportContaminatedDisruptionsArgs(
  argv: string[],
): ReportContaminatedDisruptionsArgs {
  for (const arg of argv) {
    if (arg.startsWith('--') && !KNOWN_FLAGS.has(arg)) {
      throw new Error(`Unknown option ${arg} — this report is read-only (--only, --since, --json)`)
    }
  }

  const only = readFlag(argv, '--only')
  if (only === null) {
    throw new Error('--only requires a public ID, for example --only wl-example')
  }

  const sinceRaw = readFlag(argv, '--since')
  if (sinceRaw === null) {
    throw new Error('--since requires a date, for example --since 2026-08-01')
  }
  let since: Date | undefined
  if (sinceRaw !== undefined) {
    since = new Date(sinceRaw)
    if (!/^\d{4}-\d{2}-\d{2}/.test(sinceRaw) || Number.isNaN(since.getTime())) {
      throw new Error(`--since must be an ISO date, got "${sinceRaw}"`)
    }
  }

  return { onlyPublicId: only, since, json: argv.includes('--json') }
}

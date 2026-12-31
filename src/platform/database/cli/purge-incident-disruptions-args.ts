// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { INCIDENT_WINDOW } from '../../../modules/disruptions/domain/incident-window.js'
import { readFlag } from './analyze-disruption-volume-args.js'

export interface PurgeIncidentDisruptionsArgs {
  from: Date
  to: Date
  /** Only candidates deleted within this many minutes after their creation. */
  maxLifetimeMinutes: number | undefined
  force: boolean
  /** Number of candidates the operator saw in the dry run; --force aborts on any difference. */
  expectCount: number | undefined
  /** File the manifest of the rows to delete is written to before anything is deleted. */
  exportPath: string | undefined
  batchSize: number
}

const KNOWN_FLAGS = new Set([
  '--from',
  '--to',
  '--max-lifetime-minutes',
  '--force',
  '--expect-count',
  '--export',
  '--batch-size',
])
const DEFAULT_BATCH_SIZE = 2_000
const FULL_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/

function readTimestamp(argv: string[], flag: string, fallback: Date): Date {
  const raw = readFlag(argv, flag)
  if (raw === null) {
    throw new Error(`${flag} requires a timestamp, for example ${flag} 2024-06-22T00:00:00+02:00`)
  }
  if (raw === undefined) {
    return fallback
  }
  const date = new Date(raw)
  if (!FULL_TIMESTAMP.test(raw) || Number.isNaN(date.getTime())) {
    throw new Error(
      `${flag} must be a full ISO timestamp with offset (e.g. 2024-06-22T00:00:00+02:00), got "${raw}"`,
    )
  }
  return date
}

function readInteger(argv: string[], flag: string, min: number, max: number): number | undefined {
  const raw = readFlag(argv, flag)
  if (raw === null) {
    throw new Error(`${flag} requires a number`)
  }
  if (raw === undefined) {
    return undefined
  }
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || value < min || value > max) {
    throw new Error(`${flag} must be an integer between ${min} and ${max}, got "${raw}"`)
  }
  return value
}

/**
 * Dry run by default; deleting needs --force together with --expect-count
 * and --export. The range can only be narrowed inside the documented incident
 * window (domain/incident-window.ts), never widened: a mistyped date must not
 * be able to reach other data.
 */
export function parsePurgeIncidentDisruptionsArgs(argv: string[]): PurgeIncidentDisruptionsArgs {
  for (const arg of argv) {
    if (arg.startsWith('--') && !KNOWN_FLAGS.has(arg)) {
      throw new Error(
        `Unknown option ${arg} (--from, --to, --max-lifetime-minutes, --force, --expect-count, --export, --batch-size)`,
      )
    }
  }

  const from = readTimestamp(argv, '--from', INCIDENT_WINDOW.from)
  const to = readTimestamp(argv, '--to', INCIDENT_WINDOW.to)
  if (from.getTime() >= to.getTime()) {
    throw new Error('--from must be before --to')
  }
  if (
    from.getTime() < INCIDENT_WINDOW.from.getTime() ||
    to.getTime() > INCIDENT_WINDOW.to.getTime()
  ) {
    throw new Error(
      `the range must lie inside the incident window ${INCIDENT_WINDOW.from.toISOString()} to ${INCIDENT_WINDOW.to.toISOString()}`,
    )
  }

  const maxLifetimeMinutes = readInteger(argv, '--max-lifetime-minutes', 1, 1_440)
  const expectCount = readInteger(argv, '--expect-count', 0, 10_000_000)
  const batchSize = readInteger(argv, '--batch-size', 100, 10_000) ?? DEFAULT_BATCH_SIZE
  const exportPath = readFlag(argv, '--export')
  if (exportPath === null) {
    throw new Error('--export requires a file path')
  }
  const force = argv.includes('--force')
  if (force && expectCount === undefined) {
    throw new Error('--force needs --expect-count <number from the dry run>')
  }
  if (force && exportPath === undefined) {
    throw new Error('--force needs --export <file> (the manifest of the deleted rows)')
  }

  return { from, to, maxLifetimeMinutes, force, expectCount, exportPath, batchSize }
}

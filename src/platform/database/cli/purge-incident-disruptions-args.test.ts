// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { INCIDENT_WINDOW } from '../../../modules/disruptions/domain/incident-window.js'
import { parsePurgeIncidentDisruptionsArgs } from './purge-incident-disruptions-args.js'

describe('parsePurgeIncidentDisruptionsArgs', () => {
  it('is a dry run over the whole incident window by default', () => {
    expect(parsePurgeIncidentDisruptionsArgs([])).toEqual({
      from: INCIDENT_WINDOW.from,
      to: INCIDENT_WINDOW.to,
      maxLifetimeMinutes: undefined,
      force: false,
      expectCount: undefined,
      exportPath: undefined,
      batchSize: 2000,
    })
  })

  it('narrows the range inside the window with a full timestamp', () => {
    const args = parsePurgeIncidentDisruptionsArgs([
      '--from',
      '2024-06-22T00:00:00+02:00',
      '--to',
      '2024-06-23T00:00:00+02:00',
      '--max-lifetime-minutes',
      '15',
      '--batch-size',
      '500',
    ])
    expect(args.from.toISOString()).toBe('2024-06-21T22:00:00.000Z')
    expect(args.to.toISOString()).toBe('2024-06-22T22:00:00.000Z')
    expect(args.maxLifetimeMinutes).toBe(15)
    expect(args.batchSize).toBe(500)
  })

  it('refuses a range that reaches outside the incident window', () => {
    expect(() => parsePurgeIncidentDisruptionsArgs(['--from', '2024-06-18T14:39:59Z'])).toThrow(
      'inside the incident window',
    )
    expect(() => parsePurgeIncidentDisruptionsArgs(['--to', '2024-06-25T15:12:01Z'])).toThrow(
      'inside the incident window',
    )
    expect(() => parsePurgeIncidentDisruptionsArgs(['--from', '2023-01-01T00:00:00Z'])).toThrow(
      'inside the incident window',
    )
  })

  it('rejects dates without a time or offset and an inverted range', () => {
    expect(() => parsePurgeIncidentDisruptionsArgs(['--from', '2024-06-22'])).toThrow(
      'full ISO timestamp',
    )
    expect(() => parsePurgeIncidentDisruptionsArgs(['--from', '2024-06-22T00:00:00'])).toThrow(
      'full ISO timestamp',
    )
    expect(() =>
      parsePurgeIncidentDisruptionsArgs([
        '--from',
        '2024-06-23T00:00:00Z',
        '--to',
        '2024-06-22T00:00:00Z',
      ]),
    ).toThrow('--from must be before --to')
  })

  it('needs --expect-count and --export for --force', () => {
    expect(() => parsePurgeIncidentDisruptionsArgs(['--force'])).toThrow('--expect-count')
    expect(() => parsePurgeIncidentDisruptionsArgs(['--force', '--expect-count', '5'])).toThrow(
      '--export',
    )
    expect(
      parsePurgeIncidentDisruptionsArgs([
        '--force',
        '--expect-count',
        '5',
        '--export',
        'manifest.ndjson',
      ]),
    ).toMatchObject({ force: true, expectCount: 5, exportPath: 'manifest.ndjson' })
  })

  it('rejects invalid numbers, missing values and unknown options', () => {
    expect(() => parsePurgeIncidentDisruptionsArgs(['--expect-count', 'x'])).toThrow('integer')
    expect(() => parsePurgeIncidentDisruptionsArgs(['--batch-size', '50'])).toThrow('between 100')
    expect(() => parsePurgeIncidentDisruptionsArgs(['--max-lifetime-minutes', '0'])).toThrow(
      'between 1',
    )
    expect(() => parsePurgeIncidentDisruptionsArgs(['--export', '--force'])).toThrow(
      '--export requires',
    )
    expect(() => parsePurgeIncidentDisruptionsArgs(['--delete-all'])).toThrow('Unknown option')
  })
})

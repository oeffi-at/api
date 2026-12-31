// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { parseReportContaminatedDisruptionsArgs } from './report-contaminated-disruptions-args.js'

describe('parseReportContaminatedDisruptionsArgs', () => {
  it('scans everything by default', () => {
    expect(parseReportContaminatedDisruptionsArgs([])).toEqual({
      onlyPublicId: undefined,
      since: undefined,
      json: false,
    })
  })

  it('reads --only, --since and --json', () => {
    expect(
      parseReportContaminatedDisruptionsArgs([
        '--only',
        '18-fahrtbehinderung-wegen-rettungseinsatz-2026-09-2',
        '--since',
        '2026-08-01',
        '--json',
      ]),
    ).toEqual({
      onlyPublicId: '18-fahrtbehinderung-wegen-rettungseinsatz-2026-09-2',
      since: new Date('2026-08-01'),
      json: true,
    })
  })

  it('does not consume the next option as a value', () => {
    expect(() => parseReportContaminatedDisruptionsArgs(['--only', '--json'])).toThrow(
      '--only requires a public ID',
    )
    expect(() => parseReportContaminatedDisruptionsArgs(['--since', '--json'])).toThrow(
      '--since requires a date',
    )
  })

  it('rejects an invalid date', () => {
    expect(() => parseReportContaminatedDisruptionsArgs(['--since', 'gestern'])).toThrow(
      '--since must be an ISO date',
    )
  })

  it('rejects write flags — the report never repairs', () => {
    expect(() => parseReportContaminatedDisruptionsArgs(['--force'])).toThrow('read-only')
  })
})

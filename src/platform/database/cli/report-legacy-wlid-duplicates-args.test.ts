// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { parseReportLegacyWlIdDuplicatesArgs } from './report-legacy-wlid-duplicates-args.js'

describe('parseReportLegacyWlIdDuplicatesArgs', () => {
  it('reads a calendar month with defaults', () => {
    expect(parseReportLegacyWlIdDuplicatesArgs(['--month', '2024-06'])).toEqual({
      month: { year: 2024, month: 6 },
      from: undefined,
      to: undefined,
      all: false,
      top: 15,
      json: false,
    })
  })

  it('reads an explicit window, --top and --json', () => {
    expect(
      parseReportLegacyWlIdDuplicatesArgs([
        '--from',
        '2024-06-17',
        '--to',
        '2024-06-27',
        '--top',
        '5',
        '--json',
      ]),
    ).toEqual({
      month: undefined,
      from: new Date('2024-06-17'),
      to: new Date('2024-06-27'),
      all: false,
      top: 5,
      json: true,
    })
  })

  it('accepts --all as the whole history', () => {
    expect(parseReportLegacyWlIdDuplicatesArgs(['--all']).all).toBe(true)
  })

  it('requires exactly one window', () => {
    expect(() => parseReportLegacyWlIdDuplicatesArgs([])).toThrow('give a window')
    expect(() => parseReportLegacyWlIdDuplicatesArgs(['--month', '2024-06', '--all'])).toThrow(
      'only one of',
    )
    expect(() =>
      parseReportLegacyWlIdDuplicatesArgs(['--month', '2024-06', '--from', '2024-06-01']),
    ).toThrow('only one of')
    expect(() => parseReportLegacyWlIdDuplicatesArgs(['--from', '2024-06-01'])).toThrow(
      'belong together',
    )
  })

  it('rejects invalid values', () => {
    expect(() => parseReportLegacyWlIdDuplicatesArgs(['--month', '2024-13'])).toThrow('YYYY-MM')
    expect(() =>
      parseReportLegacyWlIdDuplicatesArgs(['--from', '2024-07-01', '--to', '2024-06-01']),
    ).toThrow('--from must be before --to')
    expect(() => parseReportLegacyWlIdDuplicatesArgs(['--all', '--top', '0'])).toThrow(
      '--top must be',
    )
  })

  it('has no --force and rejects unknown options', () => {
    expect(() => parseReportLegacyWlIdDuplicatesArgs(['--all', '--force'])).toThrow('read-only')
  })
})

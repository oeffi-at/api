// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { parseAnalyzeDisruptionVolumeArgs } from './analyze-disruption-volume-args.js'

describe('parseAnalyzeDisruptionVolumeArgs', () => {
  it('reads a calendar month with defaults', () => {
    expect(parseAnalyzeDisruptionVolumeArgs(['--month', '2024-06'])).toEqual({
      month: { year: 2024, month: 6 },
      from: undefined,
      to: undefined,
      top: 15,
      title: undefined,
      json: false,
    })
  })

  it('reads an explicit window, --top and --json', () => {
    expect(
      parseAnalyzeDisruptionVolumeArgs([
        '--from',
        '2024-06-01',
        '--to',
        '2024-07-01',
        '--top',
        '5',
        '--json',
      ]),
    ).toEqual({
      month: undefined,
      from: new Date('2024-06-01'),
      to: new Date('2024-07-01'),
      top: 5,
      title: undefined,
      json: true,
    })
  })

  it('reads --title for the copies view', () => {
    expect(
      parseAnalyzeDisruptionVolumeArgs([
        '--month',
        '2024-06',
        '--title',
        'Bauarbeiten Kein Betrieb',
      ]).title,
    ).toBe('Bauarbeiten Kein Betrieb')
    expect(() => parseAnalyzeDisruptionVolumeArgs(['--month', '2024-06', '--title'])).toThrow(
      '--title requires',
    )
    expect(() => parseAnalyzeDisruptionVolumeArgs(['--month', '2024-06', '--title', ''])).toThrow(
      '--title requires',
    )
  })

  it('requires a window', () => {
    expect(() => parseAnalyzeDisruptionVolumeArgs([])).toThrow('give a window')
    expect(() => parseAnalyzeDisruptionVolumeArgs(['--from', '2024-06-01'])).toThrow(
      'give a window',
    )
  })

  it('rejects mixing --month with --from/--to', () => {
    expect(() =>
      parseAnalyzeDisruptionVolumeArgs(['--month', '2024-06', '--from', '2024-06-01']),
    ).toThrow('either --month or --from/--to')
  })

  it('rejects invalid values', () => {
    expect(() => parseAnalyzeDisruptionVolumeArgs(['--month', '2024-13'])).toThrow('YYYY-MM')
    expect(() => parseAnalyzeDisruptionVolumeArgs(['--month', '--json'])).toThrow(
      '--month requires',
    )
    expect(() =>
      parseAnalyzeDisruptionVolumeArgs(['--from', '2024-07-01', '--to', '2024-06-01']),
    ).toThrow('--from must be before --to')
    expect(() => parseAnalyzeDisruptionVolumeArgs(['--month', '2024-06', '--top', '0'])).toThrow(
      '--top must be',
    )
  })

  it('has no --force and rejects unknown options', () => {
    expect(() => parseAnalyzeDisruptionVolumeArgs(['--month', '2024-06', '--force'])).toThrow(
      'read-only',
    )
  })
})

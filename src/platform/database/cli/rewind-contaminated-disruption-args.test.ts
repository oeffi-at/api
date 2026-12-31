// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { parseRewindContaminatedDisruptionArgs } from './rewind-contaminated-disruption-args.js'

describe('parseRewindContaminatedDisruptionArgs', () => {
  it('rejects a bare --only instead of silently scanning every disruption', () => {
    expect(() =>
      parseRewindContaminatedDisruptionArgs(['--only', '--keep-through-version', '3']),
    ).toThrow('--only requires a public ID')
  })

  it('does not consume the next option as the --only value', () => {
    expect(() =>
      parseRewindContaminatedDisruptionArgs(['--only', '--keep-through-version', '3']),
    ).toThrow('--only requires a public ID')
  })

  it('requires --keep-through-version', () => {
    expect(() =>
      parseRewindContaminatedDisruptionArgs([
        '--only',
        'wl-example',
        '--retire-external-ids',
        'R147-0',
        '--category-id',
        '1',
      ]),
    ).toThrow('--keep-through-version requires a positive integer')
  })

  it('rejects a non-integer --keep-through-version', () => {
    expect(() =>
      parseRewindContaminatedDisruptionArgs([
        '--only',
        'wl-example',
        '--keep-through-version',
        'abc',
        '--retire-external-ids',
        'R147-0',
        '--category-id',
        '1',
      ]),
    ).toThrow('--keep-through-version must be a positive integer')
  })

  it('rejects zero or negative --keep-through-version', () => {
    expect(() =>
      parseRewindContaminatedDisruptionArgs([
        '--only',
        'wl-example',
        '--keep-through-version',
        '0',
        '--retire-external-ids',
        'R147-0',
        '--category-id',
        '1',
      ]),
    ).toThrow('--keep-through-version must be a positive integer')
  })

  it('rejects a bare --retire-external-ids instead of silently treating it as absent', () => {
    expect(() =>
      parseRewindContaminatedDisruptionArgs([
        '--only',
        'wl-example',
        '--keep-through-version',
        '3',
        '--retire-external-ids',
        '--category-id',
        '1',
      ]),
    ).toThrow('--retire-external-ids requires a comma-separated list of external IDs')
  })

  it('requires --category-id', () => {
    expect(() =>
      parseRewindContaminatedDisruptionArgs([
        '--only',
        'wl-example',
        '--keep-through-version',
        '3',
        '--retire-external-ids',
        'R147-0',
      ]),
    ).toThrow('--category-id requires an integer')
  })

  it('rejects a non-integer --category-id', () => {
    expect(() =>
      parseRewindContaminatedDisruptionArgs([
        '--only',
        'wl-example',
        '--keep-through-version',
        '3',
        '--retire-external-ids',
        'R147-0',
        '--category-id',
        'abc',
      ]),
    ).toThrow('--category-id must be an integer')
  })

  it('accepts the seeded negative "aufzugsservice" (elevator) category id', () => {
    expect(
      parseRewindContaminatedDisruptionArgs([
        '--only',
        'wl-example',
        '--keep-through-version',
        '3',
        '--retire-external-ids',
        'R147-0',
        '--category-id',
        '-1',
      ]).categoryId,
    ).toBe(-1)
  })

  it('parses a full, valid invocation', () => {
    expect(
      parseRewindContaminatedDisruptionArgs([
        '--only',
        'wl-example',
        '--keep-through-version',
        '3',
        '--retire-external-ids',
        'R147-0, R189-0',
        '--category-id',
        '10',
        '--related-lines',
        '1, 2',
        '--force',
      ]),
    ).toEqual({
      force: true,
      onlyPublicId: 'wl-example',
      keepThroughVersion: 3,
      retireExternalIds: ['R147-0', 'R189-0'],
      categoryId: 10,
      relatedLines: ['1', '2'],
      splitOff: false,
    })
  })

  it('defaults --related-lines to undefined and --force to false when omitted', () => {
    expect(
      parseRewindContaminatedDisruptionArgs([
        '--only',
        'wl-example',
        '--keep-through-version',
        '3',
        '--retire-external-ids',
        'R147-0',
        '--category-id',
        '10',
      ]),
    ).toEqual({
      force: false,
      onlyPublicId: 'wl-example',
      keepThroughVersion: 3,
      retireExternalIds: ['R147-0'],
      categoryId: 10,
      relatedLines: undefined,
      splitOff: false,
    })
  })

  it('treats an explicitly empty --related-lines as "clear all lines", distinct from omitting it', () => {
    expect(
      parseRewindContaminatedDisruptionArgs([
        '--only',
        'wl-example',
        '--keep-through-version',
        '3',
        '--retire-external-ids',
        'R147-0',
        '--category-id',
        '10',
        '--related-lines',
        '',
      ]).relatedLines,
    ).toEqual([])
  })

  describe('--split-off (ADR-0037)', () => {
    const base = [
      '--only',
      '18-fahrtbehinderung-wegen-rettungseinsatz-2026-09-2',
      '--keep-through-version',
      '1',
      '--retire-external-ids',
      'R3606-118,R3609-118',
      '--category-id',
      '3',
    ]

    it('is off by default', () => {
      const args = parseRewindContaminatedDisruptionArgs(base)
      expect(args.splitOff).toBe(false)
      expect(args.newCategoryId).toBeUndefined()
    })

    it('reads --split-off and --new-category-id', () => {
      const args = parseRewindContaminatedDisruptionArgs([
        ...base,
        '--split-off',
        '--new-category-id',
        '3',
      ])
      expect(args.splitOff).toBe(true)
      expect(args.newCategoryId).toBe(3)
      expect(args.force).toBe(false)
    })

    it('rejects --new-category-id without --split-off', () => {
      expect(() =>
        parseRewindContaminatedDisruptionArgs([...base, '--new-category-id', '3']),
      ).toThrow('--new-category-id only applies together with --split-off')
    })
  })
})

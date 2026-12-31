// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { parseSplitDivergedDisruptionsArgs } from './split-diverged-disruptions-args.js'

describe('parseSplitDivergedDisruptionsArgs', () => {
  it('rejects a bare --only instead of silently scanning every disruption', () => {
    expect(() => parseSplitDivergedDisruptionsArgs(['--only'])).toThrow(
      '--only requires a public ID',
    )
  })

  it('does not consume the next option as the --only value', () => {
    expect(() => parseSplitDivergedDisruptionsArgs(['--only', '--refetch', '--force'])).toThrow(
      '--only requires a public ID',
    )
  })

  it('rejects a bare --force-split instead of silently treating it as absent', () => {
    expect(() => parseSplitDivergedDisruptionsArgs(['--force-split'])).toThrow(
      '--force-split requires a comma-separated list of external IDs',
    )
  })

  it('does not consume the next option as the --force-split value', () => {
    expect(() => parseSplitDivergedDisruptionsArgs(['--force-split', '--force'])).toThrow(
      '--force-split requires a comma-separated list of external IDs',
    )
  })

  it('parses an explicit manual split', () => {
    expect(
      parseSplitDivergedDisruptionsArgs([
        '--only',
        'wl-example',
        '--force-split',
        'R668-571, R665-571',
        '--title',
        'Baustelle',
        '--description',
        'Umleitung',
        '--category-id',
        '42',
        '--related-lines',
        '1, 2',
        '--force',
      ]),
    ).toEqual({
      force: true,
      refetch: false,
      onlyPublicId: 'wl-example',
      forceSplit: {
        externalIds: ['R668-571', 'R665-571'],
        title: 'Baustelle',
        description: 'Umleitung',
        descriptionHtml: null,
        relatedLines: ['1', '2'],
        startTime: null,
        categoryId: 42,
      },
    })
  })
})

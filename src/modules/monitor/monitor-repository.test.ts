// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { collapsePhysicalMonitorPlatforms } from './monitor-repository.js'

const row = (id: number, rbl: number, line_name: string, direction: string) => ({
  id,
  rbl,
  line_name,
  direction,
  platform_label: line_name,
})

describe('collapsePhysicalMonitorPlatforms', () => {
  it('reproduces Karlsplatz as one public board per RBL and normalized U1/U2/U4 line', () => {
    const rows = [
      row(10, 4109, 'U1', ''),
      row(11, 4109, 'U1', '1'),
      row(20, 4202, 'U2', ''),
      row(21, 4202, 'u2', '2'),
      row(40, 4401, 'U4', ''),
      row(41, 4401, 'U4', '1'),
    ]

    expect(
      collapsePhysicalMonitorPlatforms(rows).map(({ id, rbl, line_name, direction }) => ({
        id,
        rbl,
        line_name,
        direction,
      })),
    ).toEqual([
      { id: 11, rbl: 4109, line_name: 'U1', direction: '1' },
      { id: 21, rbl: 4202, line_name: 'u2', direction: '2' },
      { id: 41, rbl: 4401, line_name: 'U4', direction: '1' },
    ])
    expect(rows).toHaveLength(6)
  })

  it('keeps different lines on one RBL separate and prefers the first non-empty row', () => {
    expect(
      collapsePhysicalMonitorPlatforms([
        row(1, 555, '5', 'H'),
        row(2, 555, '5', 'R'),
        row(3, 555, '5B', 'H'),
      ]).map((platform) => platform.id),
    ).toEqual([1, 3])
  })
})

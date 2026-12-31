// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { canonicalWlLineName } from './line-name.js'

describe('canonicalWlLineName (ADR-0048)', () => {
  it('maps the Badner Bahn spelling LB to WLB', () => {
    expect(canonicalWlLineName('LB')).toBe('WLB')
    expect(canonicalWlLineName(' lb ')).toBe('WLB')
  })

  it('leaves every other name unchanged apart from trimming', () => {
    expect(canonicalWlLineName('WLB')).toBe('WLB')
    expect(canonicalWlLineName('SEV WLB')).toBe('SEV WLB')
    expect(canonicalWlLineName(' 62 ')).toBe('62')
    expect(canonicalWlLineName('U6')).toBe('U6')
  })
})

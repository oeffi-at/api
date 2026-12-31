// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { categoryTitleEn } from './category-title-en.js'

describe('categoryTitleEn', () => {
  it('returns the curated title for every category the live feeds deliver', () => {
    expect(categoryTitleEn(1, 'Aufzugsstörungen')).toBe('Elevator outages')
    expect(categoryTitleEn(2, 'Störung Lang')).toBe('Long disruption')
    expect(categoryTitleEn(3, 'Störung Kurz')).toBe('Short disruption')
    expect(categoryTitleEn(13296, 'Aktuelles')).toBe('News')
    expect(categoryTitleEn(-1, 'Aufzugsservice')).toBe('Elevator service')
    expect(categoryTitleEn(-2, 'Baustelle')).toBe('Construction site')
    expect(categoryTitleEn(-3, 'Streckeninfo')).toBe('Route information')
  })

  it('covers historical legacy categories', () => {
    expect(categoryTitleEn(12, 'Verkehrsunfall')).toBe('Traffic accident')
    expect(categoryTitleEn(223, 'Haltestellenverlegung')).toBe('Stop relocation')
  })

  it('tolerates whitespace, case and Unicode normalisation differences in the German title', () => {
    expect(categoryTitleEn(3, '  störung   kurz ')).toBe('Short disruption')
    expect(categoryTitleEn(1, 'Aufzugsstörungen')).toBe('Elevator outages')
  })

  it('withholds the title when a feed reuses the id for a different category', () => {
    expect(categoryTitleEn(3, 'Polizeieinsatz')).toBeNull()
  })

  it('returns null for categories without a curated title', () => {
    expect(categoryTitleEn(901, 'Neue Kategorie')).toBeNull()
    expect(categoryTitleEn(53, 'Testfall')).toBeNull()
  })
})

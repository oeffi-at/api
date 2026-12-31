// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { isNewsDisplayCategory, isNewsSourceCategory } from './category-scope.js'

describe('isNewsSourceCategory', () => {
  it('is true for the aufzugsservice category (-1)', () => {
    expect(isNewsSourceCategory(-1)).toBe(true)
  })

  it('is true for the aktuelles category (13296)', () => {
    expect(isNewsSourceCategory(13296)).toBe(true)
  })

  it('is false for an ordinary disruption category', () => {
    expect(isNewsSourceCategory(3)).toBe(false)
  })
})

describe('isNewsDisplayCategory', () => {
  it('is true only for 13296', () => {
    expect(isNewsDisplayCategory(13296)).toBe(true)
  })

  it('is false for -1 (elevator, not "news" in the display sense)', () => {
    expect(isNewsDisplayCategory(-1)).toBe(false)
  })

  it('is false for an ordinary disruption category', () => {
    expect(isNewsDisplayCategory(3)).toBe(false)
  })
})

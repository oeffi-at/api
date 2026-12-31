// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { matchesIfNoneMatch, weakJsonEtag } from './etag.js'

describe('weakJsonEtag', () => {
  it('ist schwach, stabil und hängt vom Inhalt ab', () => {
    const etag = weakJsonEtag({ a: 1 })
    expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]{27}"$/)
    expect(weakJsonEtag({ a: 1 })).toBe(etag)
    expect(weakJsonEtag({ a: 2 })).not.toBe(etag)
  })
})

describe('matchesIfNoneMatch', () => {
  const etag = 'W/"abc"'
  it.each([
    [undefined, false],
    ['W/"abc"', true],
    ['"abc"', true],
    ['"x", W/"abc"', true],
    ['*', true],
    ['W/"abd"', false],
  ])('%s → %s', (header, expected) => {
    expect(matchesIfNoneMatch(header, etag)).toBe(expected)
  })
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { computeContentHash } from '../../disruptions/domain/content-hash.js'
import { computeSourceHash, isConsistentSource, normalizeSourceText } from './source-hash.js'

describe('normalizeSourceText', () => {
  it('composes Unicode to NFC', () => {
    const decomposed = 'Zu\u0308ge'
    expect(normalizeSourceText(decomposed)).toBe('Züge')
    expect(computeSourceHash(decomposed)).toBe(computeSourceHash('Züge'))
  })

  it('turns CRLF and lone CR into LF', () => {
    expect(normalizeSourceText('a\r\nb\rc')).toBe('a\nb\nc')
  })

  it('trims only the outside', () => {
    expect(normalizeSourceText('  U1:  Verspätungen \n')).toBe('U1:  Verspätungen')
  })

  it('keeps inner whitespace and case differences apart', () => {
    expect(computeSourceHash('a  b')).not.toBe(computeSourceHash('a b'))
    expect(computeSourceHash('a\nb')).not.toBe(computeSourceHash('a b'))
    expect(computeSourceHash('Linie')).not.toBe(computeSourceHash('linie'))
  })
})

describe('computeSourceHash', () => {
  it('is the sha256 of the normalized text, not the disruption content hash', () => {
    const text = 'Die Linie fährt wieder regulär.'
    expect(computeSourceHash(text)).toBe(createHash('sha256').update(text).digest('hex'))
    expect(computeSourceHash(text)).not.toBe(
      computeContentHash({
        categoryId: 3,
        title: text,
        description: text,
        descriptionHtml: text,
        status: 'active',
        startTime: null,
        endTime: null,
        resumeTime: null,
      }),
    )
  })
})

describe('isConsistentSource', () => {
  const text = 'Verspätungen'
  const hash = computeSourceHash(text)

  it('accepts a row whose text and hash both match', () => {
    expect(isConsistentSource({ source_text: text, source_hash: hash }, text)).toBe(true)
  })

  it('rejects a row whose stored text no longer matches its own hash', () => {
    expect(isConsistentSource({ source_text: 'Umleitung', source_hash: hash }, 'Umleitung')).toBe(
      false,
    )
  })

  it('rejects a row for a different lookup text', () => {
    expect(isConsistentSource({ source_text: text, source_hash: hash }, 'Anderer Text')).toBe(false)
  })
})

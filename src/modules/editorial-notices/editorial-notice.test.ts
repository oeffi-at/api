// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import {
  assertEditorialNoticeValidityWindow,
  editorialNoticeStatus,
  normalizeEditorialNoticeContent,
  normalizeEditorialNoticeTitle,
} from './editorial-notice.js'

describe('normalizeEditorialNoticeContent', () => {
  it('keeps the supported formatting and strips unsupported markup', () => {
    expect(
      normalizeEditorialNoticeContent(
        '<b>Titel</b>',
        'Hinweis <b>fett</b> <i>kursiv</i> <u>unterstrichen</u> <s>alt</s><script>x</script>',
      ),
    ).toEqual({
      title: 'Titel',
      text: 'Hinweis fett kursiv unterstrichen alt',
      textHtml: 'Hinweis <b>fett</b> <i>kursiv</i> <u>unterstrichen</u> <s>alt</s>',
    })
  })

  it('rejects empty and overlong notices', () => {
    expect(() => normalizeEditorialNoticeContent(null, '   ')).toThrow()
    expect(() => normalizeEditorialNoticeContent(null, 'x'.repeat(1001))).toThrow()
  })
})

describe('assertEditorialNoticeValidityWindow', () => {
  it('rejects an empty or inverted validity window', () => {
    const start = new Date('2026-09-18T12:00:00Z')
    expect(() => assertEditorialNoticeValidityWindow(start, start)).toThrow()
    expect(() =>
      assertEditorialNoticeValidityWindow(start, new Date('2026-09-18T11:00:00Z')),
    ).toThrow()
  })
})

describe('normalizeEditorialNoticeTitle', () => {
  it('normalizes a title on its own, without needing a text', () => {
    expect(normalizeEditorialNoticeTitle('<i>Titel</i>')).toBe('Titel')
    expect(normalizeEditorialNoticeTitle(null)).toBeNull()
    expect(() => normalizeEditorialNoticeTitle('x'.repeat(121))).toThrow()
  })
})

describe('editorialNoticeStatus', () => {
  const now = new Date('2026-09-27T10:00:00Z')
  const before = new Date('2026-09-27T09:00:00Z')
  const after = new Date('2026-09-27T11:00:00Z')

  it('derives the reader-facing status with the same window rule as the API', () => {
    expect(editorialNoticeStatus({ enabled: true, validFrom: null, validUntil: null }, now)).toBe(
      'active',
    )
    expect(editorialNoticeStatus({ enabled: true, validFrom: after, validUntil: null }, now)).toBe(
      'scheduled',
    )
    expect(editorialNoticeStatus({ enabled: true, validFrom: null, validUntil: before }, now)).toBe(
      'expired',
    )
    expect(editorialNoticeStatus({ enabled: false, validFrom: null, validUntil: null }, now)).toBe(
      'disabled',
    )
  })

  it('is active from valid_from inclusive and ends at valid_until exclusive', () => {
    expect(editorialNoticeStatus({ enabled: true, validFrom: now, validUntil: null }, now)).toBe(
      'active',
    )
    expect(editorialNoticeStatus({ enabled: true, validFrom: null, validUntil: now }, now)).toBe(
      'expired',
    )
  })
})

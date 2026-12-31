// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { stripVTControlCharacters } from 'node:util'

import { describe, expect, it } from 'vitest'

import type { EditorialNotice } from '../../../../modules/editorial-notices/editorial-notices-repository.js'
import {
  noticeChoiceName,
  noticeDiff,
  noticeSummary,
  scopeLabel,
  truncate,
  validityLabel,
} from './format.js'

const NOW = new Date('2026-09-27T08:00:00Z')

function notice(overrides: Partial<EditorialNotice> = {}): EditorialNotice {
  return {
    id: 7,
    scopeType: 'line',
    scopeId: 'U1',
    title: 'Hinweis zur U1',
    text: 'Ersatzverkehr am Wochenende',
    textHtml: 'Ersatzverkehr am <b>Wochenende</b>',
    enabled: true,
    validFrom: null,
    validUntil: new Date('2026-10-04T22:00:00Z'),
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

const plain = (value: string) => stripVTControlCharacters(value)

describe('format helpers', () => {
  it('labels scopes in German', () => {
    expect(scopeLabel('global', null)).toBe('Überall (global)')
    expect(scopeLabel('station', '60200123')).toBe('Station 60200123')
  })

  it('describes open validity bounds in words', () => {
    expect(validityLabel(null, null)).toBe('sofort → bis auf Weiteres')
    expect(validityLabel(new Date('2026-10-18T12:30:00Z'), null)).toBe(
      'So, 18.10.2026 14:30 → bis auf Weiteres',
    )
  })

  it('truncates with an ellipsis only when needed', () => {
    expect(truncate('kurz', 10)).toBe('kurz')
    expect(truncate('ein langer Text', 8)).toBe('ein lan…')
  })

  it('shows id, status, scope and headline in the picker', () => {
    expect(plain(noticeChoiceName(notice(), NOW))).toBe('#7 [aktiv] Linie U1 – Hinweis zur U1')
    expect(plain(noticeChoiceName(notice({ title: null, enabled: false }), NOW))).toBe(
      '#7 [deaktiviert] Linie U1 – Ersatzverkehr am Wochenende',
    )
  })

  it('includes the formatted text in the summary only when it differs', () => {
    const summary = plain(noticeSummary(notice(), NOW))

    expect(summary).toContain('Formatiert: Ersatzverkehr am <b>Wochenende</b>')
    expect(summary).toContain('Gültig:     sofort → Mo, 05.10.2026 00:00 (Wiener Zeit)')
    expect(summary).toContain('Status:     [aktiv]')
    expect(
      plain(noticeSummary(notice({ textHtml: 'Ersatzverkehr am Wochenende' }), NOW)),
    ).not.toContain('Formatiert')
  })

  it('lists only the changed fields in the diff', () => {
    const before = notice()
    const after = { ...before, title: null, validUntil: null }

    expect(noticeDiff(before, after)).toEqual([
      '  Titel: Hinweis zur U1 → (leer)',
      '  Gültig bis: Mo, 05.10.2026 00:00 → bis auf Weiteres',
    ])
    expect(noticeDiff(before, before)).toEqual([])
  })
})

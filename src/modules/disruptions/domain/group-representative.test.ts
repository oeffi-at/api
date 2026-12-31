// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { pickGroupRepresentative } from './group-representative.js'

function entry(externalId: string, title: string) {
  return { normalized: { externalId, title, description: title } }
}

describe('pickGroupRepresentative', () => {
  const withArrow = entry('R3606-118', 'Veranstaltung\nBetrieb ab Schlachthausgasse >')
  const withoutArrow = entry('R2750-118', 'Veranstaltung\nBetrieb ab Schlachthausgasse')

  it('keeps the text that is already stored, so the title never flips between ticks', () => {
    const current = {
      title: withArrow.normalized.title,
      description: withArrow.normalized.description,
    }
    expect(pickGroupRepresentative([withoutArrow, withArrow], current)).toBe(withArrow)
    expect(pickGroupRepresentative([withArrow, withoutArrow], current)).toBe(withArrow)
  })

  it('falls back to the smallest external id, independent of feed order', () => {
    expect(pickGroupRepresentative([withArrow, withoutArrow], null)).toBe(withoutArrow)
    expect(
      pickGroupRepresentative([withoutArrow, withArrow], { title: 'x', description: 'x' }),
    ).toBe(withoutArrow)
  })

  it('returns undefined for an empty group', () => {
    expect(pickGroupRepresentative([], null)).toBeUndefined()
  })
})

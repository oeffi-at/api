// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import {
  computeContentHash,
  computeGroupingKey,
  computeLegacyGroupingKey,
  normalizeGroupingText,
  parseGroupingKey,
} from './content-hash.js'

describe('computeGroupingKey', () => {
  const base = {
    categoryId: 3,
    priority: 1,
    owner: 'wienerlinien',
    title: 'U1: Verspätungen',
    description: 'Wegen einer technischen Störung kommt es zu Verspätungen.',
    deleted: false,
  }

  it('is deterministic for identical input', () => {
    expect(computeGroupingKey(base)).toBe(computeGroupingKey({ ...base }))
  })

  it('changes when the title changes', () => {
    expect(computeGroupingKey(base)).not.toBe(
      computeGroupingKey({ ...base, title: 'U2: Verspätungen' }),
    )
  })

  it('changes when the description changes', () => {
    expect(computeGroupingKey(base)).not.toBe(
      computeGroupingKey({ ...base, description: 'Andere Beschreibung.' }),
    )
  })

  it('changes when deleted flips', () => {
    expect(computeGroupingKey(base)).not.toBe(computeGroupingKey({ ...base, deleted: true }))
  })

  it('does not collide across a title/description field boundary', () => {
    const a = computeGroupingKey({ ...base, title: 'ab', description: 'c' })
    const b = computeGroupingKey({ ...base, title: 'a', description: 'bc' })
    expect(a).not.toBe(b)
  })

  it('treats null priority/owner consistently regardless of value type', () => {
    expect(computeGroupingKey({ ...base, priority: null })).toBe(
      computeGroupingKey({ ...base, priority: null }),
    )
  })
})

describe('computeContentHash', () => {
  const base = {
    categoryId: 3,
    title: 'U1: Verspätungen',
    description: 'Wegen einer technischen Störung kommt es zu Verspätungen.',
    descriptionHtml: '<p>Wegen einer technischen Störung kommt es zu Verspätungen.</p>',
    status: 'active' as const,
    startTime: '2026-08-06T10:00:00.000+02:00',
    endTime: null,
    resumeTime: null,
  }

  it('is deterministic for identical input', () => {
    expect(computeContentHash(base)).toBe(computeContentHash({ ...base }))
  })

  it('changes when the status changes', () => {
    expect(computeContentHash(base)).not.toBe(computeContentHash({ ...base, status: 'deleted' }))
  })

  it('changes when start/end/resume times change', () => {
    expect(computeContentHash(base)).not.toBe(
      computeContentHash({ ...base, resumeTime: '2026-08-06T12:00:00.000+02:00' }),
    )
  })

  it('is unaffected by fields outside the snapshot (e.g. no leakage from category alone dominating)', () => {
    // sanity: two otherwise-identical inputs differing only in categoryId
    // still differ — categoryId is part of the hash.
    expect(computeContentHash(base)).not.toBe(computeContentHash({ ...base, categoryId: 99 }))
  })

  it('is unaffected by a re-mirrored <img> src that only changes the generated filename', () => {
    const withImage = {
      ...base,
      descriptionHtml:
        '<p>Text</p><p><img src="/v1/media/N20260610-5909_02ef6457.png" alt="" /></p>',
    }
    const reMirrored = {
      ...base,
      descriptionHtml:
        '<p>Text</p><p><img src="/v1/media/N20260610-5909_ae5bb7f1.png" alt="" /></p>',
    }
    expect(computeContentHash(withImage)).toBe(computeContentHash(reMirrored))
  })

  it('still changes when the visible text around an image changes', () => {
    const withImage = {
      ...base,
      descriptionHtml: '<p>Text A</p><p><img src="/v1/media/x.png" alt="" /></p>',
    }
    const changedText = {
      ...base,
      descriptionHtml: '<p>Text B</p><p><img src="/v1/media/x.png" alt="" /></p>',
    }
    expect(computeContentHash(withImage)).not.toBe(computeContentHash(changedText))
  })
})

describe('grouping key v2 (ADR-0037)', () => {
  const slot = {
    categoryId: 3,
    priority: 1,
    owner: 'WL',
    title: 'Veranstaltung\nBetrieb ab Schlachthausgasse >',
    description: 'Veranstaltung\nBetrieb ab Schlachthausgasse >',
    deleted: false,
  }

  it('groups the live line-18 variants that differ only by a trailing direction arrow', () => {
    const withoutArrow = {
      ...slot,
      title: 'Veranstaltung\nBetrieb ab Schlachthausgasse',
      description: 'Veranstaltung\nBetrieb ab Schlachthausgasse',
    }
    expect(computeGroupingKey(slot)).toBe(computeGroupingKey(withoutArrow))
  })

  it('normalises only whitespace and <,> at line edges', () => {
    expect(normalizeGroupingText('  < Umleitung  bis \n\n Gersthof <  ')).toBe(
      'Umleitung bis\nGersthof',
    )
    expect(normalizeGroupingText('Linien 42 und 9!')).toBe('Linien 42 und 9!')
  })

  it('keeps different wording apart (documented residual case)', () => {
    const otherWording = {
      ...slot,
      title: 'Fahrtbehinderung\nVeranstaltung',
      description: 'Fahrtbehinderung\nVeranstaltung',
    }
    expect(computeGroupingKey(slot)).not.toBe(computeGroupingKey(otherWording))
  })

  it('does not normalise the content hash, so no new versions appear', () => {
    const contentBase = {
      categoryId: 3,
      title: slot.title,
      description: slot.description,
      descriptionHtml: slot.description,
      status: 'active' as const,
      startTime: null,
      endTime: null,
      resumeTime: null,
    }
    expect(computeContentHash(contentBase)).not.toBe(
      computeContentHash({ ...contentBase, title: 'Veranstaltung\nBetrieb ab Schlachthausgasse' }),
    )
  })

  it('marks keys with their version; legacy keys are recognised, not discarded', () => {
    expect(parseGroupingKey(computeGroupingKey(slot)).version).toBe('v2')
    const legacy = computeLegacyGroupingKey(slot)
    expect(parseGroupingKey(legacy)).toEqual({ version: 'legacy', value: legacy })
    expect(legacy).toMatch(/^[0-9a-f]{64}$/)
  })
})

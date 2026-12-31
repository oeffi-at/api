// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { normalizeEntry } from './normalizer.js'
import type { RawDisruptionFeedEntry } from './provider.js'

const CONTEXT = { providerId: 'wiener-linien', operatorId: 1, mediaUrlPrefix: '/v1/media/' }

function entry(overrides: Partial<RawDisruptionFeedEntry> = {}): RawDisruptionFeedEntry {
  return {
    externalId: 'abc123',
    title: 'U1: Verspätungen',
    descriptionHtml: '<p>Wegen einer Störung kommt es zu Verspätungen.</p>',
    categoryId: 3,
    startTimeSeconds: 1_754_474_400,
    endTimeSeconds: null,
    resumeTimeSeconds: null,
    relatedLineNames: ['U1'],
    elevatorAttributes: null,
    providerMeta: { priority: 1, owner: 'wienerlinien' },
    ...overrides,
  }
}

describe('normalizeEntry', () => {
  it('maps basic fields through', () => {
    const normalized = normalizeEntry(entry(), CONTEXT)

    expect(normalized).toMatchObject({
      externalId: 'abc123',
      providerId: 'wiener-linien',
      operatorId: 1,
      categoryId: 3,
      title: 'U1: Verspätungen',
      relatedLineNames: ['U1'],
      classifierVersion: expect.any(Number),
    })
    expect(normalized.startTime).toEqual(new Date(1_754_474_400 * 1000))
    expect(normalized.endTime).toBeNull()
  })

  it('classifies kind via the shared classifier', () => {
    expect(normalizeEntry(entry({ categoryId: 99 }), CONTEXT).kind).toBe('construction')
    expect(normalizeEntry(entry({ categoryId: 1 }), CONTEXT).kind).toBe('elevator')
    expect(normalizeEntry(entry({ categoryId: 3 }), CONTEXT).kind).toBe('disruption')
  })

  it('sets is_news only for category 13296, not -1', () => {
    expect(normalizeEntry(entry({ categoryId: 13296, title: 'x' }), CONTEXT).isNews).toBe(true)
    expect(normalizeEntry(entry({ categoryId: -1 }), CONTEXT).isNews).toBe(false)
    expect(normalizeEntry(entry({ categoryId: 3 }), CONTEXT).isNews).toBe(false)
  })

  it('classifies isStopChange via the shared classifier', () => {
    expect(
      normalizeEntry(entry({ title: 'Haltestelle Beispielgasse aufgelassen' }), CONTEXT)
        .isStopChange,
    ).toBe(true)
    expect(normalizeEntry(entry({ title: 'U1: Verspätungen' }), CONTEXT).isStopChange).toBe(false)
  })

  it('sanitizes descriptionHtml and produces a matching plaintext description', () => {
    const normalized = normalizeEntry(
      entry({ descriptionHtml: '<p>Hallo</p><script>alert(1)</script>' }),
      CONTEXT,
    )

    expect(normalized.descriptionHtml).not.toContain('<script')
    expect(normalized.description).not.toContain('<')
    expect(normalized.description).toContain('Hallo')
  })

  it('carries elevator attributes into kindMeta', () => {
    const normalized = normalizeEntry(
      entry({
        categoryId: 1,
        elevatorAttributes: {
          reason: 'Wartung',
          location: null,
          station: null,
          status: null,
          towards: null,
        },
      }),
      CONTEXT,
    )

    expect(normalized.kindMeta).toEqual({
      reason: 'Wartung',
      location: null,
      station: null,
      status: null,
      towards: null,
    })
  })

  it('is deterministic: identical input yields identical hashes', () => {
    const a = normalizeEntry(entry(), CONTEXT)
    const b = normalizeEntry(entry(), CONTEXT)

    expect(a.contentHash).toBe(b.contentHash)
    expect(a.groupingKey).toBe(b.groupingKey)
  })

  it('changes contentHash and groupingKey when the title changes', () => {
    const a = normalizeEntry(entry({ title: 'Titel A' }), CONTEXT)
    const b = normalizeEntry(entry({ title: 'Titel B' }), CONTEXT)

    expect(a.contentHash).not.toBe(b.contentHash)
    expect(a.groupingKey).not.toBe(b.groupingKey)
  })

  it('changes groupingKey when provider-raw priority differs, even with identical visible content', () => {
    const a = normalizeEntry(
      entry({ providerMeta: { priority: 1, owner: 'wienerlinien' } }),
      CONTEXT,
    )
    const b = normalizeEntry(
      entry({ providerMeta: { priority: 2, owner: 'wienerlinien' } }),
      CONTEXT,
    )

    expect(a.groupingKey).not.toBe(b.groupingKey)
    // priority/owner are not part of the visible content hash (they live
    // in provider_meta, not a canonical field) — see content-hash.ts.
    expect(a.contentHash).toBe(b.contentHash)
  })

  it('preserves providerMeta verbatim for the repository to store', () => {
    // relatedStops are RBL numbers (live-verified against
    // ogd_realtime/trafficInfoList — see mapping.ts), not strings.
    const normalized = normalizeEntry(
      entry({ providerMeta: { priority: 1, owner: 'x', relatedStops: [1234] } }),
      CONTEXT,
    )
    expect(normalized.providerMeta).toEqual({ priority: 1, owner: 'x', relatedStops: [1234] })
  })
})

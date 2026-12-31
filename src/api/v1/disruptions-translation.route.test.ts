// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import type { DisruptionListItem } from '../../modules/disruptions/disruptions-read-repository.js'
import type { CurrentTranslationState } from '../../modules/disruptions/translation/translations-read.js'
import {
  disruptionSchema,
  publicSourceUrl,
  toPublicDisruption,
  toPublicUpdates,
} from './disruption-model.js'
import { UNTRANSLATED_PROVIDERS } from '../../modules/disruptions/translation/translate-disruptions.js'

/**
 * The public translation contract (ADR-0034) at the mapping level — the
 * database side (eligibility, stale protection) is covered by
 * tests/integration/translation.integration.test.ts.
 */

const PROVENANCE = {
  provider: 'azure-ai-translator',
  reviewStatus: 'machine' as const,
  qualityStatus: 'active' as const,
  generatedAt: '2026-09-27T10:00:00.000Z',
}

function item(overrides: Partial<DisruptionListItem> = {}): DisruptionListItem {
  return {
    id: 'u1-verspaetungen-2026-09',
    provider: 'wiener-linien',
    operator: { id: 1, slug: 'wiener-linien', name: 'Wiener Linien' },
    kind: 'disruption',
    isNews: false,
    isStopChange: false,
    isCampaign: false,
    category: { id: 3, title: 'Störung Kurz', shortName: null },
    title: 'U1: Verspätungen',
    description: 'Wegen einer Weichenstörung.',
    descriptionHtml: '<p>Wegen einer <b>Weichenstörung</b>.</p>',
    status: 'active',
    startTime: null,
    endTime: null,
    resumeTime: null,
    firstSeenAt: '2026-09-27T09:00:00.000Z',
    lastChangedAt: '2026-09-27T09:00:00.000Z',
    descriptionChangedAt: null,
    impacts: [],
    confirmationCount: 0,
    kindMeta: null,
    relatedStopRbls: [],
    ...overrides,
  }
}

const AVAILABLE: CurrentTranslationState = {
  availability: 'available',
  en: {
    title: 'U1: Delays',
    descriptionHtml: '<p>Due to a <b>points failure</b>.</p>',
    provenance: PROVENANCE,
  },
}

describe('toPublicDisruption — translations', () => {
  it('leaves the German original untouched and adds the complete English translation', () => {
    const result = toPublicDisruption(item({ translations: AVAILABLE }))

    expect(result.title).toBe('U1: Verspätungen')
    expect(result.description).toBe('Wegen einer Weichenstörung.')
    expect(result.description_html).toBe('<p>Wegen einer <b>Weichenstörung</b>.</p>')
    expect(result.translations).toEqual({
      en: {
        title: 'U1: Delays',
        description: 'Due to a points failure.',
        description_html: '<p>Due to a <b>points failure</b>.</p>',
        provenance: {
          method: 'machine_translation',
          provider: 'azure-ai-translator',
          source_language: 'de',
          review_status: 'machine',
          quality_status: 'active',
          generated_at: '2026-09-27T10:00:00.000Z',
        },
      },
    })
    expect(result.translation_availability).toEqual({ en: 'available' })
    expect(disruptionSchema.safeParse(result).success).toBe(true)
  })

  it('omits `en` entirely when unavailable, and says so', () => {
    const result = toPublicDisruption(item({ translations: { availability: 'unavailable' } }))
    expect(result.translations).toEqual({})
    expect(result.translation_availability).toEqual({ en: 'unavailable' })
    expect(disruptionSchema.safeParse(result).success).toBe(true)
  })

  it('reports a withdrawn translation without serving any of it', () => {
    const result = toPublicDisruption(item({ translations: { availability: 'withdrawn' } }))
    expect(result.translations).toEqual({})
    expect(result.translation_availability).toEqual({ en: 'withdrawn' })
  })

  it('treats a cached item from an older release (no field) as unavailable', () => {
    const legacyCached = item()
    delete legacyCached.translations
    const result = toPublicDisruption(legacyCached)
    expect(result.translations).toEqual({})
    expect(result.translation_availability).toEqual({ en: 'unavailable' })
  })

  it('passes flagged and human review states through unchanged', () => {
    const result = toPublicDisruption(
      item({
        translations: {
          ...AVAILABLE,
          en: {
            ...AVAILABLE.en!,
            provenance: { ...PROVENANCE, reviewStatus: 'human_edited', qualityStatus: 'flagged' },
          },
        },
      }),
    )
    expect(result.translations.en?.provenance).toMatchObject({
      review_status: 'human_edited',
      quality_status: 'flagged',
    })
  })

  it('applies the terse station enrichment to German and English, never translating the station', () => {
    const terse = item({
      title: 'Züge halten',
      description: 'Züge halten',
      descriptionHtml: 'Züge halten',
      translations: {
        availability: 'available',
        en: {
          title: 'Trains are stopping',
          descriptionHtml: 'Trains are stopping',
          provenance: PROVENANCE,
        },
      },
    })
    const result = toPublicDisruption(terse, {
      locationScope: 'stations',
      affectedStations: [{ stationId: 1, name: 'Schottentor', directions: ['H'] }],
    })

    expect(result.description).toBe('Züge halten (Schottentor)')
    expect(result.description_html).toBe('Züge halten (Schottentor)')
    expect(result.translations.en?.title).toBe('Trains are stopping')
    expect(result.translations.en?.description).toBe('Trains are stopping (Schottentor)')
    expect(result.translations.en?.description_html).toBe('Trains are stopping (Schottentor)')
  })

  it('escapes station names in the English HTML as well', () => {
    const terse = item({
      title: 'Züge halten',
      description: 'Züge halten',
      descriptionHtml: 'Züge halten',
      translations: {
        availability: 'available',
        en: {
          title: 'Trains are stopping',
          descriptionHtml: 'Trains are stopping',
          provenance: PROVENANCE,
        },
      },
    })
    const result = toPublicDisruption(terse, {
      locationScope: 'stations',
      affectedStations: [{ stationId: 1, name: 'A<b>', directions: [] }],
    })
    expect(result.translations.en?.description_html).toBe('Trains are stopping (A&lt;b&gt;)')
    expect(result.translations.en?.description).toBe('Trains are stopping (A<b>)')
  })
})

describe('toPublicUpdates — history translations', () => {
  it('adds a translation per entry, and an empty object for German-only entries', () => {
    expect(
      toPublicUpdates([
        { timestamp: 't1', description: 'Alt', translations: {} },
        {
          timestamp: 't2',
          description: 'Neu',
          translations: { en: { description: 'New', provenance: PROVENANCE } },
        },
        { timestamp: 't3', description: 'Aus altem Cache' },
      ]),
    ).toEqual([
      { timestamp: 't1', description: 'Alt', translations: {} },
      {
        timestamp: 't2',
        description: 'Neu',
        translations: {
          en: {
            description: 'New',
            provenance: {
              method: 'machine_translation',
              provider: 'azure-ai-translator',
              source_language: 'de',
              review_status: 'machine',
              quality_status: 'active',
              generated_at: '2026-09-27T10:00:00.000Z',
            },
          },
        },
      },
      { timestamp: 't3', description: 'Aus altem Cache', translations: {} },
    ])
  })
})

describe('toPublicDisruption — category title (ADR-0039)', () => {
  it('adds the curated English category title next to the German original', () => {
    const result = toPublicDisruption(item())

    expect(result.category).toEqual({
      id: 3,
      title: 'Störung Kurz',
      title_en: 'Short disruption',
      short_name: null,
    })
    expect(disruptionSchema.safeParse(result).success).toBe(true)
  })

  it('returns null when no English title is maintained for the category', () => {
    const result = toPublicDisruption(
      item({ category: { id: 901, title: 'Neue Kategorie', shortName: null } }),
    )

    expect(result.category.title).toBe('Neue Kategorie')
    expect(result.category.title_en).toBeNull()
    expect(disruptionSchema.safeParse(result).success).toBe(true)
  })
})

describe('source_url and ÖBB text policy (ADR-0042)', () => {
  it('passes only https links to the original message through', () => {
    expect(publicSourceUrl('https://www.unsereoebb.at/verkehrsmeldungen/baustelle_a1')).toBe(
      'https://www.unsereoebb.at/verkehrsmeldungen/baustelle_a1',
    )
    expect(publicSourceUrl('http://www.unsereoebb.at/x')).toBeNull()
    expect(publicSourceUrl('javascript:alert(1)')).toBeNull()
    expect(publicSourceUrl('kein link')).toBeNull()
    expect(publicSourceUrl(null)).toBeNull()
    expect(publicSourceUrl(undefined)).toBeNull()
  })

  it('exposes source_url on the public shape — null for Wiener Linien and old cache entries', () => {
    const oebb = toPublicDisruption(
      item({
        provider: 'oebb',
        sourceUrl: 'https://www.unsereoebb.at/verkehrsmeldungen/baustelle_a1',
      }),
    )
    expect(oebb.source_url).toBe('https://www.unsereoebb.at/verkehrsmeldungen/baustelle_a1')
    expect(disruptionSchema.parse(oebb).source_url).toBe(oebb.source_url)
    expect(toPublicDisruption(item()).source_url).toBeNull()
    expect(toPublicDisruption(item({ sourceUrl: null })).source_url).toBeNull()
  })

  it('never machine-translates ÖBB texts, whether ÖBB is shown or not', () => {
    expect(UNTRANSLATED_PROVIDERS).toContain('oebb')
  })

  it('never serves a stored translation for an ÖBB disruption, not even an old matching one', () => {
    const oebb = toPublicDisruption(item({ provider: 'oebb', translations: AVAILABLE }))
    expect(oebb.translations).toEqual({})
    expect(oebb.translation_availability).toEqual({ en: 'unavailable' })
    expect(toPublicDisruption(item({ translations: AVAILABLE })).translation_availability).toEqual({
      en: 'available',
    })

    const updates = [
      {
        timestamp: '2026-09-27T10:00:00.000Z',
        description: 'Neu',
        translations: { en: { description: 'New', provenance: PROVENANCE } },
      },
    ]
    expect(toPublicUpdates(updates, false)[0]?.translations).toEqual({})
    expect(toPublicUpdates(updates)[0]?.translations.en?.description).toBe('New')
  })
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import type { DisruptionListItem } from '../../modules/disruptions/disruptions-read-repository.js'
import { disruptionSummarySchema, toDisruptionSummary } from './disruption-summary.js'
import { disruptionSchema, toPublicDisruption } from './disruption-model.js'

function item(overrides: Partial<DisruptionListItem> = {}): DisruptionListItem {
  return {
    id: 'u6-betriebsstoerung-2026-12-04',
    provider: 'wiener-linien',
    operator: { id: 1, slug: 'wiener-linien', name: 'Wiener Linien' },
    kind: 'disruption',
    isNews: false,
    isStopChange: false,
    category: { id: 1, title: 'Störung', shortName: null },
    title: 'U6: Betriebsstörung',
    description: 'Unregelmäßige Intervalle.',
    descriptionHtml: '<p>Unregelmäßige <b>Intervalle</b>.</p>',
    status: 'active',
    startTime: '2026-12-04T10:00:00.000Z',
    endTime: '2026-12-04T12:00:00.000Z',
    resumeTime: '2026-12-04T11:30:00.000Z',
    firstSeenAt: '2026-12-04T10:01:00.000Z',
    lastChangedAt: '2026-12-04T10:05:00.000Z',
    lastSeenAt: '2026-12-04T10:30:00.000Z',
    effectiveEndTime: '2026-12-04T11:30:00.000Z',
    descriptionChangedAt: null,
    impacts: [{ line: 'U6', precision: 'line' }],
    confirmationCount: 3,
    kindMeta: null,
    relatedStopRbls: [],
    isCampaign: false,
    translations: {
      availability: 'available',
      en: {
        title: 'U6: Service disruption',
        descriptionHtml: '<p>Irregular <b>intervals</b>.</p>',
        provenance: {
          provider: 'azure-ai-translator',
          reviewStatus: 'machine',
          qualityStatus: 'active',
          generatedAt: '2026-12-04T10:02:00.000Z',
        },
      },
    },
    incident: {
      id: 'u6-betriebsstoerung-2026-12-04',
      title: 'Betriebsstörung',
      fullTitle: 'U6: Betriebsstörung',
      lines: ['U6'],
      status: 'active',
      startTime: '2026-12-04T10:00:00.000Z',
      endTime: null,
      disruptions: [
        {
          id: 'u6-betriebsstoerung-2026-12-04',
          title: 'U6: Betriebsstörung',
          description: 'Unregelmäßige Intervalle.',
          status: 'active',
          lines: ['U6'],
          startTime: '2026-12-04T10:00:00.000Z',
          firstSeenAt: '2026-12-04T10:01:00.000Z',
          deletedAt: null,
          effectiveEndTime: null,
        },
      ],
    },
    ...overrides,
  } as DisruptionListItem
}

/** Prüft, dass jedes Feld der Summary in der vollen Form steht und dort denselben Wert hat. */
function expectSubset(summary: unknown, full: unknown, path = ''): void {
  if (summary === null || typeof summary !== 'object') {
    expect(summary, path).toEqual(full)
    return
  }
  expect(full, path).toBeTypeOf('object')
  for (const [key, value] of Object.entries(summary)) {
    expect(Object.prototype.hasOwnProperty.call(full, key), `${path}.${key}`).toBe(true)
    expectSubset(value, (full as Record<string, unknown>)[key], `${path}.${key}`)
  }
}

describe('toDisruptionSummary (ADR-0051)', () => {
  it.each([
    ['mit Übersetzung und Vorfall', item()],
    [
      'ohne Übersetzung und Vorfall',
      item({ translations: { availability: 'unavailable' }, incident: null }),
    ],
    [
      'Aufzug',
      item({
        kind: 'elevator',
        title: 'Westbahnhof',
        kindMeta: {
          station: 'Westbahnhof',
          reason: 'Defekt',
          location: null,
          status: null,
          towards: null,
        },
        incident: null,
      }),
    ],
  ])('ist eine echte Teilmenge der vollen Form mit identischen Werten (%s)', (_name, input) => {
    const full = disruptionSchema.parse(toPublicDisruption(input))
    const summary = disruptionSummarySchema.parse(toDisruptionSummary(full))
    expectSubset(summary, full)
  })

  it('lässt genau die nicht benötigten Felder weg', () => {
    const full = toPublicDisruption(item())
    const summary = toDisruptionSummary(full)
    const dropped = Object.keys(full).filter((key) => !(key in summary))
    expect(dropped.sort()).toEqual(
      ['confirmation_count', 'description_html', 'operator', 'resume_time', 'source_url'].sort(),
    )
    expect(summary.translations.en).toEqual({
      title: 'U6: Service disruption',
      description: full.translations.en?.description,
      provenance: full.translations.en?.provenance,
    })
    expect(summary.incident).not.toHaveProperty('disruptions')
    expect(summary.incident?.id).toBe('u6-betriebsstoerung-2026-12-04')
  })
})

describe('createProcessMemo (GET /v1/overview ohne Redis)', () => {
  it('baut je Schlüssel und TTL einmal, teilt laufende Aufbauten', async () => {
    const { createProcessMemo } = await import('./overview.route.js')
    let now = 0
    let builds = 0
    const memo = createProcessMemo<number>(1000, () => now)
    const produce = async () => ++builds
    const [a, b] = await Promise.all([memo('r1', produce), memo('r1', produce)])
    expect([a, b, builds]).toEqual([1, 1, 1])
    now = 999
    expect(await memo('r1', produce)).toBe(1)
    expect(await memo('r2', produce)).toBe(2)
    now = 5000
    expect(await memo('r2', produce)).toBe(3)
  })
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { campaignSetEntry, campaignTitleKey, isCampaign } from './campaign.js'

describe('campaignTitleKey (ADR-0050)', () => {
  it('ignores case, line breaks and decorations (real: 2026-11-25)', () => {
    expect(campaignTitleKey('Kein Platz für\nGewalt')).toBe('kein platz für gewalt')
    expect(campaignTitleKey('Kein Platz für ---- Gewalt ----')).toBe('kein platz für gewalt')
    expect(campaignTitleKey('  ')).toBe('')
  })

  it('matches only the marked provider and never an empty title', () => {
    const marked = new Set([campaignSetEntry('wiener-linien', 'kein platz für gewalt')])
    expect(isCampaign(marked, 'wiener-linien', 'Kein Platz für\nGewalt')).toBe(true)
    expect(isCampaign(marked, 'oebb', 'Kein Platz für Gewalt')).toBe(false)
    expect(isCampaign(marked, 'wiener-linien', '12: Rettungseinsatz')).toBe(false)
    expect(isCampaign(new Set([campaignSetEntry('wiener-linien', '')]), 'wiener-linien', '')).toBe(
      false,
    )
  })
})

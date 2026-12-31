// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { SLUG_V3_INDEX_PATTERN } from '../../../platform/database/migrations/20261205130000_slug_v3_code_index.js'
import {
  buildSlugBase,
  buildSlugBaseV2,
  buildSlugPrefixV3,
  randomSlugCode,
  resolveSlugCollision,
  SLUG_V3_ALPHABET,
  SLUG_V3_PATTERN,
} from './slug.js'

const START = Date.UTC(2026, 7, 6, 10, 0, 0) / 1000 // 2026-08-06T10:00:00Z

describe('buildSlugBase', () => {
  it('builds <line>-<title>-<year-month> for a known line and title', () => {
    expect(
      buildSlugBase({
        lineNames: ['U1'],
        title: 'Gleisarbeiten zwischen A und B',
        startTimeSeconds: START,
      }),
    ).toBe('u1-gleisarbeiten-zwischen-a-und-b-2026-08')
  })

  it('sorts and dedupes multiple line names deterministically', () => {
    expect(
      buildSlugBase({ lineNames: ['U4', 'U1', 'U1'], title: 'Störung', startTimeSeconds: START }),
    ).toBe('u1-u4-stoerung-2026-08')
  })

  it('transliterates German umlauts and ß', () => {
    expect(
      buildSlugBase({ lineNames: [], title: 'Straßenbahn Störung', startTimeSeconds: START }),
    ).toBe('strassenbahn-stoerung-2026-08')
  })

  it('falls back to "stoerung" when no line is known and the title is empty', () => {
    expect(buildSlugBase({ lineNames: [], title: '', startTimeSeconds: START })).toBe(
      'stoerung-2026-08',
    )
  })

  it('omits the date part when the start time is unknown', () => {
    expect(
      buildSlugBase({ lineNames: ['U1'], title: 'Aufzug außer Betrieb', startTimeSeconds: null }),
    ).toBe('u1-aufzug-ausser-betrieb')
  })

  it('truncates a long title at a word boundary and never ends with a dash', () => {
    const longTitle =
      'Diese Meldung hat einen sehr sehr langen Titel der weit ueber das Limit hinausgeht'
    const result = buildSlugBase({ lineNames: [], title: longTitle, startTimeSeconds: START })
    const titlePart = result.slice(0, result.length - '-2026-08'.length)

    expect(titlePart.length).toBeLessThanOrEqual(40)
    expect(titlePart.endsWith('-')).toBe(false)
    expect(titlePart).not.toBe('')
  })

  it('is stable across repeated calls with the same input (idempotency-critical)', () => {
    const input = { lineNames: ['U1'], title: 'Gleisarbeiten', startTimeSeconds: START }
    expect(buildSlugBase(input)).toBe(buildSlugBase({ ...input }))
  })
})

describe('resolveSlugCollision', () => {
  it('returns the base unchanged when it is free', () => {
    expect(resolveSlugCollision('u1-stoerung-2026-08', () => false)).toBe('u1-stoerung-2026-08')
  })

  it('appends -2 when the base is taken but -2 is free', () => {
    const taken = new Set(['u1-stoerung-2026-08'])
    expect(resolveSlugCollision('u1-stoerung-2026-08', (c) => taken.has(c))).toBe(
      'u1-stoerung-2026-08-2',
    )
  })

  it('skips already-taken suffixes to find the first free one', () => {
    const taken = new Set(['u1-stoerung-2026-08', 'u1-stoerung-2026-08-2', 'u1-stoerung-2026-08-3'])
    expect(resolveSlugCollision('u1-stoerung-2026-08', (c) => taken.has(c))).toBe(
      'u1-stoerung-2026-08-4',
    )
  })
})

describe('buildSlugBaseV2 (ADR-0041) — real Wiener Linien titles from 2026-09-27', () => {
  const START_0927 = Date.UTC(2026, 8, 27, 12, 29, 13) / 1000
  const v2 = (lineNames: string[], title: string, start: number | null = START_0927) =>
    buildSlugBaseV2({ lineNames, title, startTimeSeconds: start })

  it('does not repeat a line prefix of the title', () => {
    expect(v2(['18'], '18: Veranstaltung')).toBe('18-veranstaltung-2026-09-27')
    expect(v2(['11', '71'], '11, 71: Zentralfriedhof, 4. Tor')).toBe(
      '11-71-zentralfriedhof-4-tor-2026-09-27',
    )
    expect(v2(['U2'], 'U2: Rathaus - Kein Aufzug am Bahnsteig Richtung Seestadt')).toBe(
      'u2-rathaus-kein-aufzug-am-bahnsteig-2026-09-27',
    )
    expect(v2(['25', '26'], 'Linien 25 und 26: Betrieb ab Josef-Baumann-Gasse')).toBe(
      '25-26-josef-baumann-gasse-2026-09-27',
    )
  })

  it('keeps a prefix that does not name the disruption’s own lines', () => {
    expect(v2(['62'], 'ÖBB Bauarbeiten\nKein Betrieb')).toBe(
      '62-oebb-bauarbeiten-kein-betrieb-2026-09-27',
    )
    expect(v2(['U4'], 'Info: Verspätungen')).toBe('u4-info-verspaetungen-2026-09-27')
  })

  it('drops dates from the title — the slug carries its own', () => {
    expect(v2(['11', '71'], '11, 71: Gleisbauarbeiten ab 08.09.2026 (Phase 3)')).toBe(
      '11-71-gleisbauarbeiten-phase-3-2026-09-27',
    )
    expect(
      v2(
        ['56A', '56B', '58A', '58B'],
        '56A, 56B, 58A, 58B: Bauarbeiten Maxingstraße ab 07. April 2026',
      ),
    ).toBe('56a-56b-58a-bauarbeiten-maxingstrasse-2026-09-27')
  })

  it('drops filler words so the place survives the length limit', () => {
    expect(v2(['18'], 'Veranstaltung\nBetrieb ab Schlachthausgasse >')).toBe(
      '18-veranstaltung-schlachthausgasse-2026-09-27',
    )
    expect(v2(['18'], 'Fahrtbehinderung\nwegen Rettungseinsatz')).toBe(
      '18-fahrtbehinderung-rettungseinsatz-2026-09-27',
    )
    expect(v2(['12A'], 'Gleisbauarbeiten\nBetrieb ab Schweglerstraße 19-21')).toBe(
      '12a-gleisbauarbeiten-schweglerstrasse-19-21-2026-09-27',
    )
  })

  it('orders lines numerically and keeps at most three', () => {
    expect(v2(['WLB', '62', '18', '6'], 'Kliebergasse')).toBe('6-18-62-kliebergasse-2026-09-27')
  })

  it('uses the start day in Vienna local time', () => {
    // 23:30 UTC on the 27th is already the 28th in Vienna (CEST, UTC+2).
    expect(v2(['U4'], 'Verspätungen', Date.UTC(2026, 8, 27, 23, 30) / 1000)).toBe(
      'u4-verspaetungen-2026-09-28',
    )
  })

  it('keeps filler when nothing else is left, and never repeats the line for a bare prefix', () => {
    expect(v2(['18'], '18:')).toBe('18-2026-09-27')
    expect(v2([], '', null)).toBe('stoerung')
    expect(v2([], 'ab', null)).toBe('ab')
  })

  it('is stable across repeated calls', () => {
    expect(v2(['18'], '18: Veranstaltung')).toBe(v2(['18'], '18: Veranstaltung'))
  })
})

describe('slug v3 (ADR-0051) — examples from the ADR', () => {
  const at = (iso: string) => new Date(iso)
  const v3 = (
    lineNames: string[],
    title: string,
    firstSeenAt: Date,
    providerId = 'wiener-linien',
  ) => buildSlugPrefixV3({ lineNames, title, providerId, firstSeenAt })

  it('takes the first line of a title prefix, else the first line of the feed', () => {
    expect(v3(['U6'], 'U6: Betriebsstörung', at('2026-11-30T08:00:00Z'))).toBe('u6-2026-11-30')
    expect(v3(['48A', '52'], '48A, 52: Polizeieinsatz', at('2026-10-20T08:00:00Z'))).toBe(
      '48a-2026-10-20',
    )
    // Feed order 63A, 8A — the title names 8A first.
    expect(v3(['63A', '8A'], '8A, 63A: Rettungseinsatz', at('2026-09-20T08:00:00Z'))).toBe(
      '8a-2026-09-20',
    )
    expect(v3(['U6'], 'U6 Tscherttegasse', at('2026-11-08T08:00:00Z'))).toBe('u6-2026-11-08')
    expect(v3(['1', '62', 'WLB'], 'Laurenzgasse', at('2026-10-16T08:00:00Z'))).toBe('1-2026-10-16')
  })

  it('ignores a prefix that is no line', () => {
    expect(v3(['U4'], 'Info: Verspätungen', at('2026-09-27T08:00:00Z'))).toBe('u4-2026-09-27')
    expect(v3(['N24'], 'Rufbus N24: Umleitung', at('2026-09-27T08:00:00Z'))).toBe('n24-2026-09-27')
  })

  it('uses oebb or info without any line', () => {
    expect(v3([], 'Liesing - Mödling (13.11.2026)', at('2026-11-13T08:00:00Z'), 'oebb')).toBe(
      'oebb-2026-11-13',
    )
    expect(v3([], 'Österreich (26.11.2026)', at('2026-11-26T08:00:00Z'), 'oebb')).toBe(
      'oebb-2026-11-26',
    )
    expect(v3([], 'Frohe Weihnachten', at('2026-12-24T08:00:00Z'))).toBe('info-2026-12-24')
  })

  it('calls the Badner Bahn wlb', () => {
    expect(v3(['LB'], 'Kliebergasse', at('2026-11-25T08:00:00Z'))).toBe('wlb-2026-11-25')
    expect(v3(['WLB'], 'WLB: Verspätungen', at('2026-11-25T08:00:00Z'))).toBe('wlb-2026-11-25')
  })

  it('uses the day of first sighting in Vienna local time', () => {
    // 23:30 UTC on the 27th is already the 28th in Vienna (CEST, UTC+2).
    expect(v3(['U4'], 'Verspätungen', at('2026-09-27T23:30:00Z'))).toBe('u4-2026-09-28')
  })

  it('draws codes only from the alphabet; the full slug matches the v3 pattern', () => {
    let i = 0
    const code = randomSlugCode((max) => i++ % max)
    expect(code).toBe('23456')
    expect(randomSlugCode((max) => max - 1)).toBe('zzzzz')
    for (let n = 0; n < 200; n++) {
      const random = randomSlugCode()
      expect(random).toMatch(new RegExp(`^[${SLUG_V3_ALPHABET}]{5}$`))
      expect(`u6-2026-11-30-${random}`).toMatch(new RegExp(SLUG_V3_PATTERN))
    }
    expect('27-2026-12-05-k7m3x').toMatch(new RegExp(SLUG_V3_PATTERN))
  })

  it('does not treat legacy, v1 or v2 ids as v3', () => {
    for (const old of [
      '12345',
      'u1-gleisarbeiten-2026-08',
      'u6-betriebsstoerung-2026-11-30-3',
      'u6-2026-11-30-3',
      'u3-johnstrasse-446',
      '63a-8a-8a-63a-rettungseinsatz-2026-09',
      'liesing-moedling',
    ]) {
      expect(old).not.toMatch(new RegExp(SLUG_V3_PATTERN))
    }
  })

  it('keeps the index predicate of the migration identical to SLUG_V3_PATTERN', () => {
    expect(SLUG_V3_INDEX_PATTERN).toBe(SLUG_V3_PATTERN)
  })
})

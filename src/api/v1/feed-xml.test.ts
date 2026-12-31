// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'
import pino from 'pino'
import { XMLParser } from 'fast-xml-parser'
import { describe, expect, it } from 'vitest'

import { createApp } from '../../app/app.js'
import type { DisruptionListItem } from '../../modules/disruptions/disruptions-read-repository.js'
import type { DB } from '../../platform/database/types.js'
import { toPublicDisruption } from './disruption-model.js'
import {
  absolutizeUrls,
  buildAtomFeed,
  buildRssFeed,
  escapeXml,
  feedEntryTitle,
  toFeedEntry,
} from './feed-xml.js'
import type { FeedMeta } from './feed-xml.js'

/**
 * Feed serialization (ADR-0036) without a database — selection of the
 * entries is covered by tests/integration/feeds.integration.test.ts.
 */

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
    startTime: '2026-09-27T08:30:00.000Z',
    endTime: null,
    resumeTime: null,
    firstSeenAt: '2026-09-27T09:00:00.000Z',
    lastChangedAt: '2026-09-27T09:55:00.000Z',
    descriptionChangedAt: null,
    impacts: [
      { line: 'U1', precision: 'line' },
      { line: 'U1', precision: 'line' },
      { line: 'U2', precision: 'line' },
    ],
    confirmationCount: 0,
    kindMeta: null,
    relatedStopRbls: [],
    ...overrides,
  }
}

const URLS = { siteUrl: 'https://wien.xn--ffi-rna.at', apiOrigin: 'https://api.example.test' }

const META: FeedMeta = {
  title: 'öffi.at – Aktuelle Störungen',
  description: 'Laufende Störungen',
  siteUrl: 'https://wien.xn--ffi-rna.at',
  selfUrl: 'https://api.example.test/v1/feeds/disruptions.rss',
  language: 'de-AT',
}

const parser = new XMLParser({
  ignoreAttributes: false,
  isArray: (name) => name === 'item' || name === 'entry',
})

describe('escapeXml', () => {
  it('escapes markup characters and drops characters XML 1.0 forbids', () => {
    expect(escapeXml(`a & <b> "c" 'd'\u0001`)).toBe('a &amp; &lt;b&gt; &quot;c&quot; &apos;d&apos;')
  })
})

describe('absolutizeUrls', () => {
  it('prefixes API-relative src/href with the API origin and leaves absolute URLs alone', () => {
    const html =
      '<img src="/v1/media/a.jpg"><a href="https://x.test/">x</a><img src="//cdn.test/b.png">'

    expect(absolutizeUrls(html, 'https://api.example.test')).toBe(
      '<img src="https://api.example.test/v1/media/a.jpg"><a href="https://x.test/">x</a><img src="//cdn.test/b.png">',
    )
  })
})

describe('toFeedEntry', () => {
  it('adds a source notice with the original link when the provider has one (ADR-0042)', () => {
    const oebb = toFeedEntry(
      toPublicDisruption(
        item({
          provider: 'oebb',
          operator: { id: 2, slug: 'oebb', name: 'ÖBB' },
          sourceUrl: 'https://www.unsereoebb.at/verkehrsmeldungen/baustelle_a1?x=1&y=2',
        }),
      ),
      URLS,
    )
    expect(oebb.contentHtml).toContain(
      '<p><b>Quelle:</b> ÖBB – <a href="https://www.unsereoebb.at/verkehrsmeldungen/baustelle_a1?x=1&amp;y=2">Originalmeldung</a></p>',
    )
    expect(toFeedEntry(toPublicDisruption(item()), URLS).contentHtml).not.toContain('Quelle:')
  })

  it('builds the legacy-style title with deduplicated lines and category', () => {
    expect(feedEntryTitle(toPublicDisruption(item()))).toBe(
      'U1/U2: [Störung Kurz] U1: Verspätungen',
    )
    expect(feedEntryTitle(toPublicDisruption(item({ impacts: [] })))).toBe(
      '[Störung Kurz] U1: Verspätungen',
    )
  })

  it('links to the frontend detail page and appends the affected lines', () => {
    const entry = toFeedEntry(toPublicDisruption(item()), URLS)

    expect(entry.link).toBe('https://wien.xn--ffi-rna.at/stoerung/u1-verspaetungen-2026-09/')
    expect(entry.contentHtml).toContain('<p><b>Betroffene Linien:</b> U1, U2</p>')
  })

  it('keeps a city path in the site URL (PUBLIC_SITE_URL=https://xn--ffi-rna.at/wien after the move)', () => {
    for (const siteUrl of ['https://xn--ffi-rna.at/wien', 'https://xn--ffi-rna.at/wien/']) {
      const entry = toFeedEntry(toPublicDisruption(item()), { ...URLS, siteUrl })

      expect(entry.link).toBe('https://xn--ffi-rna.at/wien/stoerung/u1-verspaetungen-2026-09/')
    }
  })

  it('takes published from start_time and ignores last_changed_at for updated', () => {
    const entry = toFeedEntry(toPublicDisruption(item()), URLS)

    // start 08:30 precedes first sighting 09:00 → updated falls back to first_seen_at.
    expect(entry.published.toISOString()).toBe('2026-09-27T08:30:00.000Z')
    expect(entry.updated.toISOString()).toBe('2026-09-27T09:00:00.000Z')

    const changed = toFeedEntry(
      toPublicDisruption(item({ descriptionChangedAt: '2026-09-27T09:40:00.000Z' })),
      URLS,
    )
    expect(changed.updated.toISOString()).toBe('2026-09-27T09:40:00.000Z')
  })

  it('falls back to first_seen_at when the start is unknown', () => {
    const entry = toFeedEntry(toPublicDisruption(item({ startTime: null })), URLS)

    expect(entry.published.toISOString()).toBe('2026-09-27T09:00:00.000Z')
  })
})

describe('buildRssFeed', () => {
  it('produces well-formed RSS 2.0 whose HTML survives a parse round trip', () => {
    const entry = toFeedEntry(
      toPublicDisruption(
        item({ title: 'Linie 5 & 33 <Umleitung>', descriptionHtml: '<p>a]]>b</p>' }),
      ),
      URLS,
    )
    const xml = buildRssFeed([entry], META)
    const channel = parser.parse(xml).rss.channel

    expect(channel.title).toBe('öffi.at – Aktuelle Störungen')
    expect(channel['atom:link']['@_href']).toBe(META.selfUrl)
    expect(channel.lastBuildDate).toBe('Sun, 27 Sep 2026 09:00:00 GMT')
    const [rssItem] = channel.item
    expect(rssItem.title).toBe('U1/U2: [Störung Kurz] Linie 5 & 33 <Umleitung>')
    expect(rssItem.pubDate).toBe('Sun, 27 Sep 2026 08:30:00 GMT')
    expect(rssItem.guid['#text']).toBe(entry.link)
    expect(rssItem.description).toContain('<p>a]]>b</p>')
  })

  it('renders an empty feed as a valid channel without items or build date', () => {
    const channel = parser.parse(buildRssFeed([], META)).rss.channel

    expect(channel.item).toBeUndefined()
    expect(channel.lastBuildDate).toBeUndefined()
  })

  it('is deterministic for the same entries', () => {
    const entry = toFeedEntry(toPublicDisruption(item()), URLS)

    expect(buildRssFeed([entry], META)).toBe(buildRssFeed([entry], META))
  })
})

describe('buildAtomFeed', () => {
  it('produces Atom with RFC 3339 timestamps and a feed-level updated', () => {
    const entry = toFeedEntry(toPublicDisruption(item()), URLS)
    const feed = parser.parse(buildAtomFeed([entry], META)).feed

    expect(feed.updated).toBe('2026-09-27T09:00:00.000Z')
    const [atomEntry] = feed.entry
    expect(atomEntry.id).toBe(entry.link)
    expect(atomEntry.published).toBe('2026-09-27T08:30:00.000Z')
    expect(atomEntry.content['@_type']).toBe('html')
  })

  it('uses the epoch as updated for an empty feed instead of the clock', () => {
    expect(parser.parse(buildAtomFeed([], META)).feed.updated).toBe('1970-01-01T00:00:00.000Z')
  })
})

describe('GET /v1/feeds/* query validation', () => {
  const app = createApp({ db: {} as Kysely<DB>, logger: pino({ level: 'silent' }) })

  it('rejects an invalid line id list before touching the database', async () => {
    const res = await app.request('/v1/feeds/disruptions.rss?line_ids=abc')

    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: { code: 'invalid_query' } })
  })
})

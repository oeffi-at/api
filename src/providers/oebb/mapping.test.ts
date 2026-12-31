// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { mapOebbFeed } from './mapping.js'
import { parseOebbFeedXml } from './oebb-client.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const fixturesDir = path.join(__dirname, 'fixtures')

function loadFixture(name: string): unknown {
  return parseOebbFeedXml(readFileSync(path.join(fixturesDir, name), 'utf-8'))
}

describe('mapOebbFeed', () => {
  it('maps the valid feed fixture into a RawFeedBatch with grouping disabled', () => {
    const batch = mapOebbFeed(loadFixture('oebb_feed_valid.xml'))

    expect(batch.applyGrouping).toBe(false)
    expect(batch.categoryGroups).toEqual([])
    expect(batch.categories).toEqual([])
    expect(batch.entries).toHaveLength(2)

    const [baustelle, stoerfall] = batch.entries

    expect(baustelle).toMatchObject({
      externalId: 'baustelle_wienfloridsdorf-flughafenwien',
      title: 'A1 Westbahn (13.04.2026 - 27.05.2026)',
      descriptionHtml: '<p>Wegen Bauarbeiten kommt es zu Verspaetungen.</p>',
      categoryId: -2,
      resumeTimeSeconds: null,
      relatedLineNames: [],
      elevatorAttributes: null,
    })
    expect(baustelle?.startTimeSeconds).toBe(Date.UTC(2026, 3, 13, 0, 0, 0) / 1000)
    expect(baustelle?.endTimeSeconds).toBe(Date.UTC(2026, 4, 27, 23, 59, 59) / 1000)
    expect(baustelle?.providerMeta).toEqual({
      states: ['Wien', 'Niederösterreich'],
      url: 'https://www.unsereoebb.at/verkehrsmeldungen/westbahn-baustelle',
      pubDate: new Date('Mon, 01 Jan 2026 08:00:00 +0100').toISOString(),
    })

    // "Störfall" + an attributed <guid isPermaLink="true"> — both verified
    // against a real live fetch (see mapping.ts's module doc).
    expect(stoerfall).toMatchObject({
      externalId: 'stoerfall_suedbahn-verspaetungen',
      title: 'Südbahn Verspätungen',
      categoryId: -3,
      startTimeSeconds: null,
      endTimeSeconds: null,
    })
    expect(stoerfall?.providerMeta).toMatchObject({ states: ['Steiermark'] })
  })

  it('skips an item with no usable slug in its guid', () => {
    const raw = parseOebbFeedXml(
      '<rss><channel><item><title>x</title><guid>no-tilde-slug</guid><category domain="type">baustelle</category></item></channel></rss>',
    )
    expect(mapOebbFeed(raw).entries).toHaveLength(0)
  })

  it('skips an item with an unrecognized or missing category', () => {
    const raw = parseOebbFeedXml(
      '<rss><channel><item><title>x</title><guid>https://x/~foo~</guid><category domain="type">unknown-type</category></item></channel></rss>',
    )
    expect(mapOebbFeed(raw).entries).toHaveLength(0)
  })

  it('handles a feed with zero items', () => {
    const raw = parseOebbFeedXml('<rss><channel><title>t</title></channel></rss>')
    expect(mapOebbFeed(raw).entries).toEqual([])
  })

  it('strips empty paragraph wrappers from the description', () => {
    const raw = parseOebbFeedXml(
      '<rss><channel><item><title>x</title><guid>https://x/~foo~</guid>' +
        '<category domain="type">streckeninfo</category>' +
        '<description>&lt;p&gt;&amp;nbsp;&lt;/p&gt;&lt;p&gt;Echter Text&lt;/p&gt;</description>' +
        '</item></channel></rss>',
    )
    expect(mapOebbFeed(raw).entries[0]?.descriptionHtml).toBe('<p>Echter Text</p>')
  })
})

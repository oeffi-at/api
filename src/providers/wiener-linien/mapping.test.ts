// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { isUnusableEntry, mapDisruptionsFeed, mapNewsFeed } from './mapping.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const fixturesDir = path.join(__dirname, 'fixtures')

function loadFixture(name: string): unknown {
  return JSON.parse(readFileSync(path.join(fixturesDir, name), 'utf-8'))
}

describe('mapDisruptionsFeed', () => {
  it('maps the valid disruptions fixture into a RawFeedBatch with grouping enabled', () => {
    const batch = mapDisruptionsFeed(loadFixture('wl_disruptions_feed_valid.json'))

    expect(batch.applyGrouping).toBe(true)
    expect(batch.categoryGroups).toEqual([{ id: 1, name: 'stoerunglang' }])
    expect(batch.categories).toEqual([
      { id: 3, groupId: 1, name: 'stoerungkurz', title: 'Stoerung Kurz' },
    ])
    expect(batch.entries).toHaveLength(2)

    const [entry, elevatorEntry] = batch.entries
    expect(entry).toMatchObject({
      externalId: 'abc123',
      title: 'U1: Verspaetungen',
      categoryId: 3,
      relatedLineNames: ['U1'],
      elevatorAttributes: null,
    })
    expect(entry?.startTimeSeconds).not.toBeNull()
    expect(entry?.endTimeSeconds).toBeNull()
    expect(entry?.providerMeta).toEqual({ priority: 1, owner: 'wienerlinien', relatedStops: [] })

    // Live-verified against ogd_realtime/trafficInfoList: relatedStops is a
    // number array of RBLs (the same identity monitor_platforms.rbl uses),
    // not strings — this is what the new monitor-disruptions correlation
    // (see monitor.route.ts) matches against.
    expect(elevatorEntry?.providerMeta).toEqual({
      priority: 1,
      owner: 'wienerlinien',
      relatedStops: [4936, 4939],
    })
    expect(elevatorEntry?.relatedLineNames).toEqual(['U3'])
  })

  it('keeps the unchanged trafficInfo as source (ADR-0052)', () => {
    const feed = loadFixture('wl_disruptions_feed_valid.json') as {
      data: { trafficInfos: unknown[] }
    }
    const batch = mapDisruptionsFeed(feed)
    expect(batch.entries[0]?.source).toBe(feed.data.trafficInfos[0])
  })

  it('skips a category-2 entry with no resume time (redundant with the newsList long-construction item)', () => {
    const raw = {
      data: {
        trafficInfoCategoryGroups: [],
        trafficInfoCategories: [],
        trafficInfos: [
          {
            name: 'long-1',
            title: 'Langzeitbaustelle',
            description: '',
            refTrafficInfoCategoryId: 2,
            time: { start: '2026-08-06T10:00:00.000+02:00' },
          },
        ],
      },
    }

    expect(mapDisruptionsFeed(raw).entries).toEqual([])
  })

  it('keeps a category-2 entry that DOES have a resume time', () => {
    const raw = {
      data: {
        trafficInfoCategoryGroups: [],
        trafficInfoCategories: [],
        trafficInfos: [
          {
            name: 'short-2',
            title: 'Störung U4',
            description: '',
            refTrafficInfoCategoryId: 2,
            time: {
              start: '2026-08-06T10:00:00.000+02:00',
              resume: '2026-08-06T12:00:00.000+02:00',
            },
          },
        ],
      },
    }

    expect(mapDisruptionsFeed(raw).entries).toHaveLength(1)
  })

  it('maps elevator attributes when present, regardless of category', () => {
    const raw = {
      data: {
        trafficInfoCategoryGroups: [],
        trafficInfoCategories: [],
        trafficInfos: [
          {
            name: 'el-1',
            title: 'Aufzug außer Betrieb',
            description: '',
            refTrafficInfoCategoryId: 1,
            attributes: {
              reason: 'Wartung',
              location: 'Bahnsteig',
              station: 'Karlsplatz',
              status: 'ausser_betrieb',
              towards: 'Meidling',
            },
          },
        ],
      },
    }

    const [entry] = mapDisruptionsFeed(raw).entries
    expect(entry?.elevatorAttributes).toEqual({
      reason: 'Wartung',
      location: 'Bahnsteig',
      station: 'Karlsplatz',
      status: 'ausser_betrieb',
      towards: 'Meidling',
    })
  })
})

describe('WL line name aliases (ADR-0048)', () => {
  it('maps the Badner Bahn spelling LB to WLB in both feeds', () => {
    const traffic = {
      data: {
        trafficInfoCategoryGroups: [],
        trafficInfoCategories: [],
        trafficInfos: [
          {
            name: 'R1718-399',
            title: 'Bauarbeiten',
            description: '',
            refTrafficInfoCategoryId: 3,
            relatedLines: ['LB', '62'],
          },
        ],
      },
    }
    expect(mapDisruptionsFeed(traffic).entries[0]?.relatedLineNames).toEqual(['WLB', '62'])

    const news = {
      data: {
        pois: [
          {
            name: 'news-lb',
            title: 'Fahrplaninformation',
            description: '',
            refPoiCategoryId: 13296,
            relatedLines: ['LB'],
          },
        ],
      },
    }
    expect(mapNewsFeed(news).entries[0]?.relatedLineNames).toEqual(['WLB'])
  })
})

describe('mapNewsFeed', () => {
  it('maps the valid news fixture into a RawFeedBatch with grouping disabled', () => {
    const batch = mapNewsFeed(loadFixture('wl_news_feed_valid.json'))

    expect(batch.applyGrouping).toBe(false)
    expect(batch.categories).toEqual([
      { id: 13296, groupId: null, name: 'aktuelles', title: 'Aktuelles' },
    ])
    expect(batch.entries).toHaveLength(1)

    const [entry] = batch.entries
    expect(entry).toMatchObject({
      externalId: 'news-1',
      categoryId: 13296,
      relatedLineNames: ['U1'],
      elevatorAttributes: null,
      resumeTimeSeconds: null,
    })
    expect(entry?.startTimeSeconds).not.toBeNull()
  })

  it('skips a poi with a missing/non-numeric category id', () => {
    const raw = {
      data: {
        pois: [{ name: 'x', title: 'x', description: '' }],
      },
    }

    expect(mapNewsFeed(raw).entries).toEqual([])
  })

  it("sources an elevator (-1) entry's window from attributes.ausVon/ausBis, not time.start/end", () => {
    const raw = {
      data: {
        pois: [
          {
            name: 'aufzug-1',
            title: 'Aufzug Karlsplatz außer Betrieb',
            description: '',
            refPoiCategoryId: -1,
            attributes: {
              ausVon: '06.08.2026 08:00',
              ausBis: '06.08.2026 18:00',
              relatedLines: ['U1', 'U4'],
              reason: 'Reparatur',
            },
          },
        ],
      },
    }

    const [entry] = mapNewsFeed(raw).entries
    expect(entry?.categoryId).toBe(-1)
    expect(entry?.relatedLineNames).toEqual(['U1', 'U4'])
    expect(entry?.elevatorAttributes).toMatchObject({ reason: 'Reparatur' })
    expect(entry?.startTimeSeconds).toBe(Date.UTC(2026, 7, 6, 8, 0) / 1000)
    expect(entry?.endTimeSeconds).toBe(Date.UTC(2026, 7, 6, 18, 0) / 1000)
  })

  it('a non-elevator poi uses time.start/end and relatedLines directly', () => {
    const raw = {
      data: {
        pois: [
          {
            name: 'news-2',
            title: 'Neue Fahrplaninformation',
            description: '',
            refPoiCategoryId: 13296,
            time: { start: '2026-08-06T08:00:00.000+02:00' },
            relatedLines: ['U4'],
          },
        ],
      },
    }

    const [entry] = mapNewsFeed(raw).entries
    expect(entry?.relatedLineNames).toEqual(['U4'])
    expect(entry?.elevatorAttributes).toBeNull()
    expect(entry?.startTimeSeconds).not.toBeNull()
  })

  it("carries a poi's relatedStops (RBLs) into providerMeta instead of dropping them", () => {
    // Live-verified against ogd_realtime/newsList: both elevator and
    // regular "aktuelles" pois commonly carry a populated top-level
    // relatedStops — previously always discarded (providerMeta: {}),
    // permanently misclassifying these as line-wide.
    const raw = {
      data: {
        pois: [
          {
            name: 'news-3',
            title: '73A: Geringergasse ab 20.11.2023',
            description: '',
            refPoiCategoryId: 13296,
            time: { start: '2026-08-06T08:00:00.000+02:00' },
            relatedLines: ['73A'],
            relatedStops: [1320],
          },
        ],
      },
    }

    const [entry] = mapNewsFeed(raw).entries
    expect(entry?.providerMeta).toEqual({ relatedStops: [1320] })
  })

  it("carries an elevator poi's relatedStops into providerMeta too", () => {
    const raw = {
      data: {
        pois: [
          {
            name: 'aufzug-2',
            title: 'Längenfeldgasse',
            description: '',
            refPoiCategoryId: -1,
            attributes: { ausVon: '10.09.2026 01:15', ausBis: '10.09.2026 05:15' },
            relatedStops: [4438, 4612],
          },
        ],
      },
    }

    const [entry] = mapNewsFeed(raw).entries
    expect(entry?.providerMeta).toEqual({ relatedStops: [4438, 4612] })
  })
})

// Bericht „Einzelanalyse 6 Monate“ vom 2026-12-04: WL-Testmeldungen und eine
// Meldung ganz ohne Titel (51B/E4, 19.10.) im Live-Feed.
describe('test messages and entries without a title (Nachtrag ADR-0035)', () => {
  it('recognises the real test titles and keeps real messages', () => {
    for (const title of [
      '72: Dies ist eine Testmeldung',
      'Testfall',
      'E4: Testfall',
      'Badner Bahn: Testfall',
      '',
      '  \n ',
    ]) {
      expect(isUnusableEntry(title), title).toBe(true)
    }
    for (const title of [
      '71: Verkehrsunfall',
      'Testfahrten der U5',
      '13A: Testbetrieb mit E-Bussen',
      'Krieau',
    ]) {
      expect(isUnusableEntry(title), title).toBe(false)
    }
  })

  it('drops them from both feeds', () => {
    const info = (name: string, title: string) => ({
      name,
      title,
      description: '',
      refTrafficInfoCategoryId: 2,
      time: { resume: '2026-09-23T10:00:00Z' },
      relatedLines: ['71'],
    })
    const traffic = {
      data: {
        trafficInfoCategoryGroups: [],
        trafficInfoCategories: [],
        trafficInfos: [
          info('I20260923-0001', '72: Dies ist eine Testmeldung'),
          info('I20261019-0002', ''),
          info('I20260923-0003', '71: Verkehrsunfall'),
        ],
      },
    }
    expect(mapDisruptionsFeed(traffic).entries.map((e) => e.externalId)).toEqual(['I20260923-0003'])
    const news = {
      data: {
        pois: [
          { name: 'n1', title: 'E4: Testfall', description: '', refPoiCategoryId: 13296 },
          { name: 'n2', title: 'Fahrplaninformation', description: '', refPoiCategoryId: 13296 },
        ],
      },
    }
    expect(mapNewsFeed(news).entries.map((e) => e.externalId)).toEqual(['n2'])
  })
})

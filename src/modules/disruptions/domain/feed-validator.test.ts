// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { parseOebbFeedXml } from '../../../providers/oebb/oebb-client.js'
import { validateDisruptionsFeed, validateNewsFeed, validateOebbFeed } from './feed-validator.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const fixturesDir = path.join(__dirname, '..', '..', '..', 'providers', 'wiener-linien', 'fixtures')
const oebbFixturesDir = path.join(__dirname, '..', '..', '..', 'providers', 'oebb', 'fixtures')

function loadFixture(name: string): unknown {
  return JSON.parse(readFileSync(path.join(fixturesDir, name), 'utf-8'))
}

function loadOebbFixture(name: string): unknown {
  return parseOebbFeedXml(readFileSync(path.join(oebbFixturesDir, name), 'utf-8'))
}

/**
 * Ported case-for-case from the legacy tests/FeedValidatorTest.php
 * (legacy system) — same fixture files, mirrored
 * under src/providers/wiener-linien/fixtures/.
 */
describe('validateDisruptionsFeed', () => {
  it('accepts a valid disruptions feed', () => {
    expect(validateDisruptionsFeed(loadFixture('wl_disruptions_feed_valid.json'))).toEqual([])
  })

  it('rejects a feed missing the trafficInfos key', () => {
    const errors = validateDisruptionsFeed(
      loadFixture('wl_disruptions_feed_broken_missing_key.json'),
    )
    expect(errors.length).toBeGreaterThan(0)
  })

  it('rejects a feed with trafficInfos as a non-array', () => {
    const errors = validateDisruptionsFeed(
      loadFixture('wl_disruptions_feed_broken_wrong_type.json'),
    )
    expect(errors.length).toBeGreaterThan(0)
  })

  it('rejects a null feed', () => {
    expect(validateDisruptionsFeed(null).length).toBeGreaterThan(0)
  })

  it('rejects a scalar feed', () => {
    expect(validateDisruptionsFeed('not-an-object').length).toBeGreaterThan(0)
  })

  it('rejects an empty data object', () => {
    expect(validateDisruptionsFeed({ data: {} }).length).toBeGreaterThan(0)
  })
})

describe('validateNewsFeed', () => {
  it('accepts a valid news feed', () => {
    expect(validateNewsFeed(loadFixture('wl_news_feed_valid.json'))).toEqual([])
  })

  it('rejects a news feed missing the pois key', () => {
    expect(validateNewsFeed(loadFixture('wl_news_feed_broken_empty.json')).length).toBeGreaterThan(
      0,
    )
  })
})

/**
 * Ported case-for-case from the legacy tests/FeedValidatorTest.php's ÖBB
 * section (legacy system) — same fixture scenarios
 * (valid feed with items, empty channel, no channel, unparseable XML),
 * re-expressed as XML fixture files parsed via parseOebbFeedXml instead
 * of PHP's simplexml_load_string.
 */
describe('validateOebbFeed', () => {
  it('accepts a valid feed with items', () => {
    expect(validateOebbFeed(loadOebbFixture('oebb_feed_valid.xml'))).toEqual([])
  })

  it('rejects a feed with an empty channel', () => {
    expect(
      validateOebbFeed(loadOebbFixture('oebb_feed_broken_empty_channel.xml')).length,
    ).toBeGreaterThan(0)
  })

  it('rejects a feed with no channel element at all', () => {
    expect(
      validateOebbFeed(loadOebbFixture('oebb_feed_broken_no_channel.xml')).length,
    ).toBeGreaterThan(0)
  })

  it('rejects unparseable XML (parseOebbFeedXml already returned null)', () => {
    expect(validateOebbFeed(null).length).toBeGreaterThan(0)
  })

  it('rejects a scalar feed', () => {
    expect(validateOebbFeed('not-an-object').length).toBeGreaterThan(0)
  })
})

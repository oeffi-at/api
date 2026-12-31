// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { XMLParser } from 'fast-xml-parser'

import { safeFetch } from '../../platform/http/safe-http-client.js'
import type { DisruptionProvider } from '../../modules/disruptions/provider.js'

/** Matches ImportRun.source / SourceStatus.source (already listed in api/v1/context.route.ts's KNOWN_SOURCES). */
export const OEBB_SOURCES = ['oebb'] as const
export type OebbSource = (typeof OEBB_SOURCES)[number]

export interface OebbClientConfig {
  feedUrl: string
  connectTimeoutMs: number
  totalTimeoutMs: number
  maxBytes: number
}

function isOebbSource(source: string): source is OebbSource {
  return (OEBB_SOURCES as readonly string[]).includes(source)
}

/**
 * `<item>`/`<category>` are forced to arrays regardless of how many the
 * feed contains — fast-xml-parser otherwise returns a bare object for a
 * single occurrence, which would make mapping.ts's array handling
 * inconsistent between a feed with one item and a feed with several.
 * Attributes (`<category domain="type">`) are kept, under the `@_` prefix
 * — the only place this feed uses them (see mapping.ts).
 */
const XML_PARSER = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  isArray: (name) => name === 'item' || name === 'category',
})

/**
 * Parses raw ÖBB RSS/XML feed text into the same "parsed unknown" shape
 * `validateOebbFeed`/`mapOebbFeed` expect. Exported standalone (not just
 * used internally by fetchRawFeed) so feed-validator.test.ts and
 * mapping.test.ts can turn fixture XML into that shape without going
 * through a mocked fetch — mirrors how the Wiener Linien fixtures are
 * plain JSON.parse'd directly in their own tests.
 *
 * @returns the parsed object, or `null` if the XML doesn't parse at all
 *          (fast-xml-parser throws on some malformed input, e.g.
 *          mismatched tags — never propagated, treated the same as any
 *          other "unusable feed" outcome).
 */
export function parseOebbFeedXml(xml: string): unknown {
  try {
    return XML_PARSER.parse(xml) as unknown
  } catch {
    return null
  }
}

/**
 * Fetches the public ÖBB `unsereoebb.at` verkehrsmeldungen RSS/XML feed
 * (no API key — same public-feed shape as Wiener Linien's OGD feeds).
 * Implements the DisruptionProvider capability (modules/disruptions/
 * provider.ts) — this class only fetches and parses; structural
 * validation (modules/disruptions/domain/feed-validator.ts) and mapping
 * into RawDisruptionFeedEntry (mapping.ts) happen afterward, same split
 * as providers/wiener-linien/wl-client.ts.
 */
export class OebbDisruptionProvider implements DisruptionProvider {
  readonly providerId = 'oebb'
  readonly sources = OEBB_SOURCES

  constructor(
    private readonly config: OebbClientConfig,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  /**
   * @returns the parsed feed, or `null` if the source is unreachable,
   *          times out, or does not return parseable XML. Never throws.
   */
  async fetchRawFeed(source: string): Promise<unknown> {
    if (!isOebbSource(source)) {
      throw new Error(`OebbDisruptionProvider: unknown source "${source}"`)
    }

    const host = new URL(this.config.feedUrl).hostname

    const result = await safeFetch(
      this.config.feedUrl,
      {
        allowedHosts: [host],
        connectTimeoutMs: this.config.connectTimeoutMs,
        totalTimeoutMs: this.config.totalTimeoutMs,
        maxBytes: this.config.maxBytes,
      },
      this.fetchImpl,
    )

    if (!result) {
      return null
    }

    return parseOebbFeedXml(result.body.toString('utf-8'))
  }
}

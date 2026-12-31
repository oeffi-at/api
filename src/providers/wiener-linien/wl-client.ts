// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { safeFetch } from '../../platform/http/safe-http-client.js'
import type { DisruptionProvider } from '../../modules/disruptions/provider.js'

/** Matches ImportRun.source / SourceStatus.source. */
export const WL_SOURCES = ['wl_traffic', 'wl_news'] as const
export type WienerLinienSource = (typeof WL_SOURCES)[number]

export interface WienerLinienClientConfig {
  disruptionsFeedUrl: string
  newsFeedUrl: string
  connectTimeoutMs: number
  totalTimeoutMs: number
  maxBytes: number
}

const FEED_URL_BY_SOURCE: Record<WienerLinienSource, (config: WienerLinienClientConfig) => string> =
  {
    wl_traffic: (config) => config.disruptionsFeedUrl,
    wl_news: (config) => config.newsFeedUrl,
  }

function isWienerLinienSource(source: string): source is WienerLinienSource {
  return (WL_SOURCES as readonly string[]).includes(source)
}

/**
 * Fetches the two public Wiener Linien OGD real-time feeds (trafficInfoList,
 * newsList — no API key needed.
 * DisruptionProvider capability (modules/disruptions/provider.ts) — this
 * class only fetches and JSON.parses; structural validation
 * (modules/disruptions/domain/feed-validator.ts) and mapping into
 * RawDisruptionFeedEntry (mapping.ts) happen afterward, deliberately kept
 * out of this class so a failed/malformed fetch and a failed validation
 * are both simple, uniform "no data" outcomes for the calling job.
 */
export class WienerLinienDisruptionProvider implements DisruptionProvider {
  readonly providerId = 'wiener-linien'
  readonly sources = WL_SOURCES

  constructor(
    private readonly config: WienerLinienClientConfig,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  /**
   * @returns the parsed JSON body, or `null` if the source is unreachable,
   *          times out, or does not return valid JSON. Never throws.
   */
  async fetchRawFeed(source: string): Promise<unknown> {
    if (!isWienerLinienSource(source)) {
      throw new Error(`WienerLinienDisruptionProvider: unknown source "${source}"`)
    }

    const url = FEED_URL_BY_SOURCE[source](this.config)
    const host = new URL(url).hostname

    const result = await safeFetch(
      url,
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

    try {
      return JSON.parse(result.body.toString('utf-8')) as unknown
    } catch {
      return null
    }
  }
}

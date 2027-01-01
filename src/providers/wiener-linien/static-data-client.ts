// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { safeFetchWithOutcome } from '../../platform/http/safe-http-client.js'
import type { SafeFetchFailure } from '../../platform/http/safe-http-client.js'
import type {
  StaticTransitDataBatch,
  StaticTransitDataProvider,
} from '../../modules/shared/static-transit-data-provider.js'
import { checkWfsCompleteness, mapLinesWfs, mapStationsWfs } from './static-data-mapping.js'

/**
 * The WFS answers in bursts of 500s, alternating with good responses. The
 * default backoff (ADR-0019: two retries within 1.5 s) can fall entirely into
 * one burst, and the next run is a day away. This is a background job, so the
 * attempts are spread over about two and a half minutes instead:
 * 5 + 10 + 20 + 40 + 80 s.
 */
const MAX_RETRIES = 5
const RETRY_DELAY_MS = 5_000

/**
 * Why a feed is unusable: the download failed after all retries
 * (SafeFetchFailure), the body is not JSON, or its content cannot be mapped.
 */
export type StaticFeedFailure = SafeFetchFailure | { reason: 'invalid_json' | 'invalid_data' }

export interface WienerLinienStaticDataConfig {
  linesWfsUrl: string
  stationsWfsUrl: string
  connectTimeoutMs: number
  totalTimeoutMs: number
  maxBytes: number
  /** Called when a feed is rejected as a detectably partial result set — the job logs it. */
  onIncomplete?: (feed: 'lines' | 'stations', reason: string) => void
  /** Called for every feed that could not be downloaded or read — the job logs why. */
  onFeedFailed?: (feed: 'lines' | 'stations', failure: StaticFeedFailure) => void
}

async function fetchJson(
  feed: 'lines' | 'stations',
  url: string,
  config: WienerLinienStaticDataConfig,
  fetchImpl?: typeof fetch,
): Promise<unknown> {
  const host = new URL(url).hostname

  const outcome = await safeFetchWithOutcome(
    url,
    {
      allowedHosts: [host],
      connectTimeoutMs: config.connectTimeoutMs,
      totalTimeoutMs: config.totalTimeoutMs,
      maxBytes: config.maxBytes,
      maxRetries: MAX_RETRIES,
      retryDelayMs: RETRY_DELAY_MS,
    },
    fetchImpl,
  )
  if (!outcome.ok) {
    config.onFeedFailed?.(feed, {
      reason: outcome.reason,
      ...(outcome.status === undefined ? {} : { status: outcome.status }),
    })
    return null
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(outcome.result.body.toString('utf-8'))
  } catch {
    config.onFeedFailed?.(feed, { reason: 'invalid_json' })
    return null
  }
  // A literal JSON `null` would otherwise pass for an already reported failure.
  if (parsed === null) {
    config.onFeedFailed?.(feed, { reason: 'invalid_data' })
  }
  return parsed
}

/**
 * Fetches Vienna's public Open Data WFS feeds for Wiener Linien's static
 * network (line geometry + stops) — `data.wien.gv.at`, not
 * `wienerlinien.at`'s own real-time OGD API (a different host, see
 * WL_STATIC_*_WFS_URL in platform/config/env.ts). Implements the
 * StaticTransitDataProvider capability (modules/shared/), alongside
 * WienerLinienDisruptionProvider's separate DisruptionProvider capability
 * — same provider, two small capabilities (docs/ARCHITECTURE.md §4).
 *
 * Fail-closed: both feeds must fetch and parse successfully, or the whole
 * batch is `null` — never persists a half-updated dataset (see
 * modules/shared/static-transit-data-provider.ts's module doc). The same
 * holds for a feed whose own WFS metadata says it is only part of the
 * result set (checkWfsCompleteness) — such a batch never reaches stop
 * reconciliation or the deletion guard.
 */
export class WienerLinienStaticDataProvider implements StaticTransitDataProvider {
  readonly providerId = 'wiener-linien'

  constructor(
    private readonly config: WienerLinienStaticDataConfig,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  async fetchStaticData(): Promise<StaticTransitDataBatch | null> {
    const [linesRaw, stationsRaw] = await Promise.all([
      fetchJson('lines', this.config.linesWfsUrl, this.config, this.fetchImpl),
      fetchJson('stations', this.config.stationsWfsUrl, this.config, this.fetchImpl),
    ])
    if (linesRaw === null || stationsRaw === null) {
      return null
    }

    for (const [feed, raw] of [
      ['lines', linesRaw],
      ['stations', stationsRaw],
    ] as const) {
      const completeness = checkWfsCompleteness(raw)
      if (!completeness.complete) {
        this.config.onIncomplete?.(feed, completeness.reason ?? 'unvollstaendig')
        return null
      }
    }

    const lineGeometries = mapLinesWfs(linesRaw)
    const stops = mapStationsWfs(stationsRaw)
    if (lineGeometries === null) {
      this.config.onFeedFailed?.('lines', { reason: 'invalid_data' })
    }
    if (stops === null) {
      this.config.onFeedFailed?.('stations', { reason: 'invalid_data' })
    }
    if (lineGeometries === null || stops === null) {
      return null
    }

    return { stops, lineGeometries }
  }
}

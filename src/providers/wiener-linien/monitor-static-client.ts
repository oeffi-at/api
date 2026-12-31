// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { safeFetch } from '../../platform/http/safe-http-client.js'
import { mapMonitorStaticBatch } from './monitor-static-mapping.js'
import type { MonitorStaticBatch } from './monitor-static-mapping.js'

export interface MonitorStaticDataConfig {
  stationsCsvUrl: string
  stopsCsvUrl: string
  platformsCsvUrl: string
  linesCsvUrl: string
  routesCsvUrl: string
  connectTimeoutMs: number
  totalTimeoutMs: number
  maxBytes: number
}

async function fetchCsv(
  url: string,
  config: MonitorStaticDataConfig,
  fetchImpl?: typeof fetch,
): Promise<string | null> {
  const host = new URL(url).hostname
  const result = await safeFetch(
    url,
    {
      allowedHosts: [host],
      connectTimeoutMs: config.connectTimeoutMs,
      totalTimeoutMs: config.totalTimeoutMs,
      maxBytes: config.maxBytes,
    },
    fetchImpl,
  )
  return result ? result.body.toString('utf-8') : null
}

/**
 * Fetches the five real Wiener Linien Open Data CSVs the Abfahrtsmonitor
 * stop directory is built from (`wienerlinien.at/ogd_realtime/doku/ogd/` —
 * see platform/config/env.ts's WL_MONITOR_*_CSV_URL and
 * docs/adr/0033-wl-ogd-source-migration.md). Fail-closed like
 * WienerLinienStaticDataProvider: all five must fetch successfully, or the
 * whole batch is `null` — never persists a half-updated directory.
 */
export class WienerLinienMonitorStaticProvider {
  readonly providerId = 'wiener-linien'

  constructor(
    private readonly config: MonitorStaticDataConfig,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  async fetchMonitorStaticData(): Promise<MonitorStaticBatch | null> {
    const [stationsCsv, stopsCsv, platformsCsv, linesCsv, routesCsv] = await Promise.all([
      fetchCsv(this.config.stationsCsvUrl, this.config, this.fetchImpl),
      fetchCsv(this.config.stopsCsvUrl, this.config, this.fetchImpl),
      fetchCsv(this.config.platformsCsvUrl, this.config, this.fetchImpl),
      fetchCsv(this.config.linesCsvUrl, this.config, this.fetchImpl),
      fetchCsv(this.config.routesCsvUrl, this.config, this.fetchImpl),
    ])
    if (
      stationsCsv === null ||
      stopsCsv === null ||
      platformsCsv === null ||
      linesCsv === null ||
      routesCsv === null
    ) {
      return null
    }

    try {
      return mapMonitorStaticBatch(stationsCsv, stopsCsv, platformsCsv, linesCsv, routesCsv)
    } catch {
      return null
    }
  }
}

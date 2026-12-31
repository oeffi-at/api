// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { safeFetchWithOutcome } from '../../platform/http/safe-http-client.js'
import { mapMonitorResponse } from './monitor-realtime-mapping.js'
import type { CanonicalDeparture } from './monitor-realtime-mapping.js'

export interface MonitorRealtimeConfig {
  baseUrl: string
  connectTimeoutMs: number
  totalTimeoutMs: number
  maxBytes: number
}

/**
 * Live proxy to Wiener Linien's real-time departure monitor
 * (`ogd_realtime/monitor`, verified live 2026-08-17, query param verified
 * live again 2026-09-19 — see docs/adr/0013-monitor-stop-identity.md and
 * docs/adr/0033-wl-ogd-source-migration.md). Never caches/stores results —
 * real-time data goes stale in seconds, unlike the static stop directory
 * (monitor-static-client.ts). One request per call, batching all of a
 * station's RBLs into repeated `stopId` query params (verified live: the
 * endpoint returns one `monitors[]` entry per requested StopID/RBL in a
 * single response, and its own JSON response still labels the value `rbl`
 * — see monitor-static-mapping.ts's module doc for why `stopId` and `rbl`
 * are the same identifier). `rbl` is still accepted by Wiener Linien but
 * marked "(veraltet)" in their current interface docs; `stopId` is the
 * name to use going forward.
 */
export class WienerLinienMonitorRealtimeClient {
  constructor(
    private readonly config: MonitorRealtimeConfig,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  async fetchDepartures(rbls: number[]): Promise<CanonicalDeparture[] | null> {
    if (rbls.length === 0) {
      return []
    }

    const url = new URL(this.config.baseUrl)
    for (const rbl of rbls) {
      url.searchParams.append('stopId', String(rbl))
    }

    const host = url.hostname
    const outcome = await safeFetchWithOutcome(
      url.toString(),
      {
        allowedHosts: [host],
        connectTimeoutMs: this.config.connectTimeoutMs,
        totalTimeoutMs: this.config.totalTimeoutMs,
        maxBytes: this.config.maxBytes,
        // Unlike every other safeFetch caller, this one runs synchronously
        // per user request (not in a background cron job) — safeFetch's
        // default retries would both add user-facing latency and multiply
        // load against Wiener Linien's live API per incoming request, the
        // exact cost concern ADR-0013 §3 raised for this endpoint.
        maxRetries: 0,
      },
      this.fetchImpl,
    )
    // Every failure below ends as the same user-facing "unreachable" state,
    // so the log line is the only place that says which one it was (a
    // network problem vs. Wiener Linien answering with something we cannot
    // read). Only RBLs and status codes are logged — no response bodies.
    if (!outcome.ok) {
      console.error('WL monitor request failed:', {
        rbls,
        reason: outcome.reason,
        status: outcome.status,
      })
      return null
    }

    let raw: unknown
    try {
      raw = JSON.parse(outcome.result.body.toString('utf-8')) as unknown
    } catch {
      console.error('WL monitor response is not JSON:', { rbls })
      return null
    }
    let departures: CanonicalDeparture[] | null
    try {
      departures = mapMonitorResponse(raw)
    } catch {
      departures = null
    }
    if (departures === null) {
      console.error('WL monitor response has an unexpected structure:', {
        rbls,
        message: describeMessage(raw),
      })
    }
    return departures
  }
}

/** WL's own `message` block (value/messageCode), if any — a short, non-personal status line. */
function describeMessage(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || !('message' in raw)) return undefined
  const message = (raw as { message: unknown }).message
  if (typeof message !== 'object' || message === null) return undefined
  const { value, messageCode } = message as { value?: unknown; messageCode?: unknown }
  return { value, messageCode }
}

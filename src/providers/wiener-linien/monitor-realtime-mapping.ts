// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Pure mapping for Wiener Linien's real-time departure monitor endpoint
 * (`ogd_realtime/monitor?rbl=...`, verified live 2026-08-17 — see
 * fixtures/wl_monitor_realtime_response.json, a real captured response,
 * and docs/adr/0013-monitor-stop-identity.md). A single request accepts
 * multiple `rbl` query params and returns one `monitors[]` entry per RBL
 * (also verified live) — the client (monitor-realtime-client.ts) always
 * batches a station's platforms into one upstream request.
 */

import { canonicalWlLineName } from './line-name.js'

export interface CanonicalDeparture {
  rbl: number
  /** Canonical spelling (line-name.ts), e.g. the feed's `WLB` stays `WLB`. */
  lineName: string
  /**
   * Wiener Linien's numeric `LineID` (`lines[].lineId`, e.g. 399 for the
   * Badner Bahn), the same id as `monitor_platforms.wl_line_id`. Null when
   * the feed omits it. Lets a departure be matched to its platform even when
   * the two feeds spell the line differently (ADR-0048).
   */
  wlLineId: number | null
  towards: string
  barrierFree: boolean
  /**
   * Whether the vehicle serving this departure is air-conditioned, from
   * `departure.vehicle.cooling` (present in the captured fixture). Null when
   * the feed carries no vehicle block or no `cooling` flag for this
   * departure — never inferred from the line.
   */
  airConditioned: boolean | null
  /** Minutes until departure, as reported by the API (can be 0 = "at the stop now"). */
  countdown: number
  timePlanned: string
  /** Null when no real-time data is available for this specific departure — never fabricated as equal to timePlanned. */
  timeReal: string | null
}

interface MonitorResponse {
  data: {
    monitors: Array<{
      locationStop: { properties: { attributes: { rbl: number } } }
      lines: Array<{
        name: string
        lineId?: unknown
        towards: string
        barrierFree: boolean
        /**
         * Verified live 2026-11-25 (U6 Neue Donau, platform towards
         * Floridsdorf closed): for a line without any upcoming departure WL
         * sends `departures` without a `departure` list. That is "no
         * departures at this platform", not a broken response.
         */
        departures?: {
          departure?: Array<{
            departureTime: { timePlanned: string; timeReal?: string; countdown: number }
            vehicle?: { cooling?: unknown }
          }>
        }
      }>
    }>
  }
}

function isMonitorResponse(value: unknown): value is MonitorResponse {
  if (typeof value !== 'object' || value === null || !('data' in value)) return false
  const data = (value as { data: unknown }).data
  return (
    typeof data === 'object' &&
    data !== null &&
    Array.isArray((data as { monitors: unknown }).monitors)
  )
}

/** Returns `null` for a structurally invalid response — same fail-closed convention as the ÖBB/WL disruption feed validators, never a partial/best-guess parse. */
export function mapMonitorResponse(raw: unknown): CanonicalDeparture[] | null {
  if (!isMonitorResponse(raw)) {
    return null
  }

  const departures: CanonicalDeparture[] = []
  for (const monitor of raw.data.monitors) {
    const rbl = monitor.locationStop.properties.attributes.rbl
    for (const line of monitor.lines) {
      // Anything but an array (absent, null, or an unexpected shape) means
      // "no departures at this platform" — one odd line must never turn the
      // whole station into "unreachable".
      const list = line.departures?.departure
      for (const departure of Array.isArray(list) ? list : []) {
        departures.push({
          rbl,
          lineName: canonicalWlLineName(line.name),
          wlLineId:
            typeof line.lineId === 'number' && Number.isInteger(line.lineId) ? line.lineId : null,
          towards: line.towards,
          barrierFree: line.barrierFree,
          airConditioned:
            typeof departure.vehicle?.cooling === 'boolean' ? departure.vehicle.cooling : null,
          countdown: departure.departureTime.countdown,
          timePlanned: departure.departureTime.timePlanned,
          timeReal: departure.departureTime.timeReal ?? null,
        })
      }
    }
  }
  return departures
}

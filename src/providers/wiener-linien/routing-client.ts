// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { safeFetchWithOutcome } from '../../platform/http/safe-http-client.js'
import type {
  JourneyEndpoint,
  JourneyPlanResult,
  JourneyPlanner,
  JourneyQuery,
} from '../../modules/journeys/domain/journey.js'
import type { PlaceFinder, PlaceSearchResult } from '../../modules/journeys/domain/place.js'
import { mapRoutingResponse } from './routing-mapping.js'
import { mapStopFinderResponse } from './stopfinder-mapping.js'

export interface RoutingClientConfig {
  /** `https://www.wienerlinien.at/ogd_routing/XML_TRIP_REQUEST2` */
  baseUrl: string
  connectTimeoutMs: number
  totalTimeoutMs: number
  maxBytes: number
}

const viennaParts = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Vienna',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

/** `YYYYMMDD` und `HHMM` in Wiener Ortszeit, wie EFA sie erwartet. */
function efaDateTime(instant: Date): { date: string; time: string } {
  const parts = Object.fromEntries(
    viennaParts.formatToParts(instant).map((p) => [p.type, p.value]),
  ) as Record<string, string>
  return {
    date: `${parts.year}${parts.month}${parts.day}`,
    time: `${parts.hour}${parts.minute}`,
  }
}

/**
 * Koordinaten werden vor dem Weiterreichen auf 4 Nachkommastellen (~10 m)
 * gerundet: genau genug für den Fußweg zur Haltestelle, aber kein exakter
 * Standort, der an Dritte geht (ADR-0056, Datenschutz).
 */
function setEndpoint(url: URL, prefix: 'origin' | 'destination', endpoint: JourneyEndpoint): void {
  if (endpoint.kind === 'station') {
    url.searchParams.set(`type_${prefix}`, 'stopID')
    url.searchParams.set(`name_${prefix}`, endpoint.diva)
  } else {
    url.searchParams.set(`type_${prefix}`, 'coord')
    url.searchParams.set(
      `name_${prefix}`,
      `${endpoint.lon.toFixed(4)}:${endpoint.lat.toFixed(4)}:WGS84[dd.ddddd]`,
    )
  }
}

export function buildRoutingUrl(baseUrl: string, query: JourneyQuery): URL {
  const url = new URL(baseUrl)
  url.searchParams.set('outputFormat', 'JSON')
  url.searchParams.set('coordOutputFormat', 'WGS84[dd.ddddd]')
  setEndpoint(url, 'origin', query.from)
  setEndpoint(url, 'destination', query.to)
  const { date, time } = efaDateTime(query.time)
  url.searchParams.set('itdDate', date)
  url.searchParams.set('itdTime', time)
  url.searchParams.set('itdTripDateTimeDepArr', query.arriveBy ? 'arr' : 'dep')
  return url
}

/** Stopfinder neben dem Trip-Request (`…/ogd_routing/XML_STOPFINDER_REQUEST`). */
export function buildStopFinderUrl(baseUrl: string, text: string): URL {
  const url = new URL('XML_STOPFINDER_REQUEST', baseUrl)
  url.searchParams.set('outputFormat', 'JSON')
  url.searchParams.set('coordOutputFormat', 'WGS84[dd.ddddd]')
  url.searchParams.set('type_sf', 'any')
  url.searchParams.set('name_sf', text)
  // Haltestellen (2), Straßen (4) und Adressen (8); Orte und POIs nicht.
  url.searchParams.set('anyObjFilter_sf', '14')
  url.searchParams.set('anyMaxSizeHitList', '10')
  url.searchParams.set('locationServerActive', '1')
  return url
}

/**
 * Open-Data-Routing der Wiener Linien (EFA, `ogd_routing/XML_TRIP_REQUEST2`),
 * auf der Open-Data-Seite der WL als freie Schnittstelle genannt (CC BY,
 * kein Schlüssel). Live geprüft 2026-12-18/19, siehe ADR-0056.
 *
 * Läuft je Nutzeranfrage, daher ohne Retries (wie der Abfahrtsmonitor).
 * Start und Ziel werden nie geloggt, nur Grund und Status eines Fehlers.
 */
export class WienerLinienRoutingClient implements JourneyPlanner, PlaceFinder {
  constructor(
    private readonly config: RoutingClientConfig,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  /** JSON der Quelle oder `null`; protokolliert nur Grund und Status, nie die Anfrage. */
  private async fetchJson(url: URL, label: string): Promise<unknown> {
    const outcome = await safeFetchWithOutcome(
      url.toString(),
      {
        allowedHosts: [url.hostname],
        connectTimeoutMs: this.config.connectTimeoutMs,
        totalTimeoutMs: this.config.totalTimeoutMs,
        maxBytes: this.config.maxBytes,
        maxRetries: 0,
      },
      this.fetchImpl,
    )
    if (!outcome.ok) {
      console.error(`WL ${label} request failed:`, {
        reason: outcome.reason,
        status: outcome.status,
      })
      return null
    }
    try {
      return JSON.parse(outcome.result.body.toString('utf-8')) as unknown
    } catch {
      console.error(`WL ${label} response is not JSON`)
      return null
    }
  }

  async plan(query: JourneyQuery): Promise<JourneyPlanResult> {
    const raw = await this.fetchJson(buildRoutingUrl(this.config.baseUrl, query), 'routing')
    if (raw === null) return { ok: false, reason: 'unavailable' }

    const mapped = mapRoutingResponse(raw)
    if (mapped === null) {
      console.error('WL routing response has an unexpected structure')
      return { ok: false, reason: 'unavailable' }
    }
    if (mapped.kind === 'unknown_place') {
      return { ok: false, reason: 'unknown_place' }
    }
    return { ok: true, journeys: mapped.journeys }
  }

  async findPlaces(text: string): Promise<PlaceSearchResult> {
    const raw = await this.fetchJson(buildStopFinderUrl(this.config.baseUrl, text), 'stopfinder')
    if (raw === null) return { ok: false, reason: 'unavailable' }
    const places = mapStopFinderResponse(raw)
    if (places === null) {
      console.error('WL stopfinder response has an unexpected structure')
      return { ok: false, reason: 'unavailable' }
    }
    return { ok: true, places }
  }
}

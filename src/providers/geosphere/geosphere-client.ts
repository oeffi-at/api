// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { safeFetch } from '../../platform/http/safe-http-client.js'
import type { WeatherProvider, WeatherReading } from '../../modules/weather/provider.js'

/** 10-minute TAWES station readings dataset. */
const DATASET = 'station/current/tawes-v1-10min'
/** Air temperature 2m above ground. */
const PARAMETER = 'TL'

/** Austria: realistic range roughly -40..+50 °C — guards against a malformed/garbage reading being treated as real. */
const MIN_PLAUSIBLE_C = -40
const MAX_PLAUSIBLE_C = 50

export interface GeoSphereClientConfig {
  baseUrl: string
  connectTimeoutMs: number
  totalTimeoutMs: number
  maxBytes: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Pure parsing/validation, kept separate from the network call so it stays
 * fixture-testable without mocking fetch — port of
 * `GeoSphereClient::parseResponse` (legacy GeoSphereClient.php).
 * Fail-safe throughout: any unexpected shape returns `null`, never throws.
 *
 * Expected shape (GeoSphere Data Hub "station/current" JSON,
 * GeoJSON-ish FeatureCollection):
 * ```
 * {
 *   "timestamps": ["2026-08-06T12:00:00+00:00"],
 *   "features": [
 *     { "properties": { "station": "11035", "parameters": { "TL": { "data": [23.4] } } } }
 *   ]
 * }
 * ```
 */
export function parseGeoSphereResponse(json: unknown, stationId: string): WeatherReading | null {
  if (!isRecord(json) || !Array.isArray(json.timestamps)) {
    return null
  }

  const timestamp = json.timestamps[0]
  if (typeof timestamp !== 'string' || timestamp === '') {
    return null
  }
  const observedAtMs = Date.parse(timestamp)
  if (Number.isNaN(observedAtMs)) {
    return null
  }

  if (!Array.isArray(json.features)) {
    return null
  }

  for (const feature of json.features) {
    if (!isRecord(feature) || !isRecord(feature.properties)) {
      continue
    }
    const properties = feature.properties
    if (properties.station !== stationId) {
      continue
    }

    const parameters = isRecord(properties.parameters) ? properties.parameters : null
    const parameter = parameters && isRecord(parameters[PARAMETER]) ? parameters[PARAMETER] : null
    const data = parameter && Array.isArray(parameter.data) ? parameter.data : null
    const temperature = data ? data[0] : undefined

    if (typeof temperature !== 'number' || Number.isNaN(temperature)) {
      return null
    }
    if (temperature < MIN_PLAUSIBLE_C || temperature > MAX_PLAUSIBLE_C) {
      return null
    }

    return { temperatureC: temperature, observedAt: new Date(observedAtMs) }
  }

  return null
}

/**
 * Fetches the current temperature from the public GeoSphere Austria Data
 * Hub API (no API key). Implements the WeatherProvider capability
 * (modules/weather/provider.ts) — called exclusively server-side, never
 * proxied to the browser (docs/PROJECT_GUIDE.md §4: no
 * third-party requests from the frontend).
 */
export class GeoSphereWeatherProvider implements WeatherProvider {
  readonly providerId = 'geosphere'

  constructor(
    private readonly config: GeoSphereClientConfig,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  async fetchCurrentTemperature(stationId: string): Promise<WeatherReading | null> {
    const url = new URL(`${this.config.baseUrl.replace(/\/+$/, '')}/v1/${DATASET}`)
    url.searchParams.set('parameters', PARAMETER)
    url.searchParams.set('station_ids', stationId)

    const host = new URL(this.config.baseUrl).hostname

    const result = await safeFetch(
      url.toString(),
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

    let json: unknown
    try {
      json = JSON.parse(result.body.toString('utf-8'))
    } catch {
      return null
    }

    return parseGeoSphereResponse(json, stationId)
  }
}

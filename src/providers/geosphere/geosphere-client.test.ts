// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest'

import { GeoSphereWeatherProvider, parseGeoSphereResponse } from './geosphere-client.js'

const STATION_ID = '11035'

function validResponse(temperature = 31.4) {
  return {
    timestamps: ['2026-08-06T12:00:00+00:00'],
    features: [
      { properties: { station: STATION_ID, parameters: { TL: { data: [temperature] } } } },
    ],
  }
}

/**
 * Ported case-for-case from the legacy tests/GeoSphereClientTest.php
 * (legacy system).
 */
describe('parseGeoSphereResponse', () => {
  it('parses a valid response successfully', () => {
    const result = parseGeoSphereResponse(validResponse(), STATION_ID)
    expect(result).not.toBeNull()
    expect(result?.temperatureC).toBe(31.4)
    expect(result?.observedAt.getTime()).toBe(Date.parse('2026-08-06T12:00:00+00:00'))
  })

  it('rejects a response for a different station', () => {
    const wrongStation = validResponse()
    wrongStation.features[0]!.properties.station = '99999'
    expect(parseGeoSphereResponse(wrongStation, STATION_ID)).toBeNull()
  })

  it('rejects a response missing timestamps', () => {
    expect(parseGeoSphereResponse({ features: [] }, STATION_ID)).toBeNull()
  })

  it('rejects a response with an empty timestamps array', () => {
    expect(parseGeoSphereResponse({ timestamps: [], features: [] }, STATION_ID)).toBeNull()
  })

  it('rejects a response missing features', () => {
    expect(
      parseGeoSphereResponse({ timestamps: ['2026-08-06T12:00:00+00:00'] }, STATION_ID),
    ).toBeNull()
  })

  it('rejects an implausibly high temperature (999°C)', () => {
    expect(parseGeoSphereResponse(validResponse(999), STATION_ID)).toBeNull()
  })

  it('rejects an implausibly low temperature (-100°C)', () => {
    expect(parseGeoSphereResponse(validResponse(-100), STATION_ID)).toBeNull()
  })

  it('rejects a non-numeric temperature value', () => {
    const raw = validResponse()
    // @ts-expect-error deliberately wrong type, mirroring a malformed feed
    raw.features[0]!.properties.parameters.TL.data[0] = 'not-a-number'
    expect(parseGeoSphereResponse(raw, STATION_ID)).toBeNull()
  })

  it('rejects a scalar response', () => {
    expect(parseGeoSphereResponse('not-an-object', STATION_ID)).toBeNull()
  })

  it('rejects a null response', () => {
    expect(parseGeoSphereResponse(null, STATION_ID)).toBeNull()
  })

  it('rejects an empty object response', () => {
    expect(parseGeoSphereResponse({}, STATION_ID)).toBeNull()
  })
})

const CONFIG = {
  baseUrl: 'https://dataset.api.hub.geosphere.at',
  connectTimeoutMs: 1000,
  totalTimeoutMs: 1000,
  maxBytes: 1024 * 1024,
}

describe('GeoSphereWeatherProvider', () => {
  it('declares its provider id', () => {
    const provider = new GeoSphereWeatherProvider(CONFIG)
    expect(provider.providerId).toBe('geosphere')
  })

  it('fetches from the dataset URL with the station id and parameter as query params', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify(validResponse()), { status: 200 }))
    const provider = new GeoSphereWeatherProvider(CONFIG, fetchImpl)

    const result = await provider.fetchCurrentTemperature(STATION_ID)

    expect(result?.temperatureC).toBe(31.4)
    const calledUrl = fetchImpl.mock.calls[0]?.[0] as URL
    expect(calledUrl.pathname).toBe('/v1/station/current/tawes-v1-10min')
    expect(calledUrl.searchParams.get('parameters')).toBe('TL')
    expect(calledUrl.searchParams.get('station_ids')).toBe(STATION_ID)
  })

  it('returns null (never throws) when the underlying fetch fails', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('ECONNRESET'))
    const provider = new GeoSphereWeatherProvider(CONFIG, fetchImpl)

    await expect(provider.fetchCurrentTemperature(STATION_ID)).resolves.toBeNull()
  })

  it('returns null for a response that is not valid JSON', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('not json', { status: 200 }))
    const provider = new GeoSphereWeatherProvider(CONFIG, fetchImpl)

    await expect(provider.fetchCurrentTemperature(STATION_ID)).resolves.toBeNull()
  })

  it('returns null for a non-2xx response', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('error', { status: 500 }))
    const provider = new GeoSphereWeatherProvider(CONFIG, fetchImpl)

    await expect(provider.fetchCurrentTemperature(STATION_ID)).resolves.toBeNull()
  })
})

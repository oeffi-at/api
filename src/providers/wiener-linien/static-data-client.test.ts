// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest'

import { WienerLinienStaticDataProvider } from './static-data-client.js'

const CONFIG = {
  linesWfsUrl: 'https://data.wien.gv.at/daten/geo?typeName=ogdwien:OEFFLINIENOGD',
  stationsWfsUrl: 'https://data.wien.gv.at/daten/geo?typeName=ogdwien:OEFFHALTESTOGD',
  connectTimeoutMs: 1000,
  totalTimeoutMs: 5000,
  maxBytes: 1024 * 1024,
}

const VALID_LINES = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      geometry: {
        type: 'LineString',
        coordinates: [
          [16, 48],
          [16.1, 48.1],
        ],
      },
      properties: { LBEZEICHNUNG: 'N6' },
    },
  ],
}

const VALID_STATIONS = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [16, 48] },
      properties: { OBJECTID: 1, HTXT: 'Test Stop', HTXTK: 'Test', HLINIEN: 'N6' },
    },
  ],
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 })
}

describe('WienerLinienStaticDataProvider', () => {
  it('declares its provider id', () => {
    const provider = new WienerLinienStaticDataProvider(CONFIG)
    expect(provider.providerId).toBe('wiener-linien')
  })

  it('fetches both feeds and combines them into one batch', async () => {
    const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = input.toString()
      if (url.includes('OEFFLINIENOGD')) {
        return jsonResponse(VALID_LINES)
      }
      if (url.includes('OEFFHALTESTOGD')) {
        return jsonResponse(VALID_STATIONS)
      }
      throw new Error(`unexpected url ${url}`)
    })
    const provider = new WienerLinienStaticDataProvider(
      CONFIG,
      fetchImpl as unknown as typeof fetch,
    )

    const batch = await provider.fetchStaticData()

    expect(batch).not.toBeNull()
    expect(batch?.lineGeometries).toHaveLength(1)
    expect(batch?.stops).toHaveLength(1)
  })

  it('returns null (fail-closed) when only one of the two feeds fails', async () => {
    const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = input.toString()
      if (url.includes('OEFFLINIENOGD')) {
        return jsonResponse(VALID_LINES)
      }
      throw new Error('ECONNRESET')
    })
    const provider = new WienerLinienStaticDataProvider(
      CONFIG,
      fetchImpl as unknown as typeof fetch,
    )

    await expect(provider.fetchStaticData()).resolves.toBeNull()
  })

  it('returns null when a feed is structurally invalid', async () => {
    const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = input.toString()
      if (url.includes('OEFFLINIENOGD')) {
        return jsonResponse({ not: 'a feature collection' })
      }
      return jsonResponse(VALID_STATIONS)
    })
    const provider = new WienerLinienStaticDataProvider(
      CONFIG,
      fetchImpl as unknown as typeof fetch,
    )

    await expect(provider.fetchStaticData()).resolves.toBeNull()
  })

  it('returns null (never throws) when both fetches fail', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('ECONNRESET'))
    const provider = new WienerLinienStaticDataProvider(CONFIG, fetchImpl)

    await expect(provider.fetchStaticData()).resolves.toBeNull()
  })

  it('returns null and reports why when a feed is only a page of the full result set', async () => {
    const partialStations = { ...VALID_STATIONS, numberMatched: 10407, numberReturned: 1 }
    const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = input.toString()
      if (url.includes('OEFFLINIENOGD')) {
        return jsonResponse(VALID_LINES)
      }
      return jsonResponse(partialStations)
    })
    const onIncomplete = vi.fn()
    const provider = new WienerLinienStaticDataProvider(
      { ...CONFIG, onIncomplete },
      fetchImpl as unknown as typeof fetch,
    )

    await expect(provider.fetchStaticData()).resolves.toBeNull()
    expect(onIncomplete).toHaveBeenCalledWith('stations', expect.stringContaining('numberMatched'))
  })

  it('accepts complete feeds that carry matching WFS metadata', async () => {
    const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = input.toString()
      if (url.includes('OEFFLINIENOGD')) {
        return jsonResponse({ ...VALID_LINES, numberMatched: 1, numberReturned: 1 })
      }
      return jsonResponse({ ...VALID_STATIONS, numberMatched: 1, numberReturned: 1 })
    })
    const provider = new WienerLinienStaticDataProvider(
      CONFIG,
      fetchImpl as unknown as typeof fetch,
    )

    await expect(provider.fetchStaticData()).resolves.not.toBeNull()
  })
})

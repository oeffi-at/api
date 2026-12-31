// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest'

import { WienerLinienDisruptionProvider } from './wl-client.js'

const CONFIG = {
  disruptionsFeedUrl: 'https://www.wienerlinien.at/ogd_realtime/trafficInfoList',
  newsFeedUrl: 'https://www.wienerlinien.at/ogd_realtime/newsList',
  connectTimeoutMs: 1000,
  totalTimeoutMs: 1000,
  maxBytes: 1024 * 1024,
}

describe('WienerLinienDisruptionProvider', () => {
  it('declares its provider id and sources', () => {
    const provider = new WienerLinienDisruptionProvider(CONFIG)
    expect(provider.providerId).toBe('wiener-linien')
    expect(provider.sources).toEqual(['wl_traffic', 'wl_news'])
  })

  it('fetches and JSON-parses the disruptions feed from the configured URL', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    const provider = new WienerLinienDisruptionProvider(CONFIG, fetchImpl)

    const result = await provider.fetchRawFeed('wl_traffic')

    expect(result).toEqual({ ok: true })
    expect(fetchImpl).toHaveBeenCalledWith(
      new URL(CONFIG.disruptionsFeedUrl),
      expect.objectContaining({ redirect: 'manual' }),
    )
  })

  it('fetches the news feed from its own configured URL', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ pois: [] }), { status: 200 }))
    const provider = new WienerLinienDisruptionProvider(CONFIG, fetchImpl)

    const result = await provider.fetchRawFeed('wl_news')

    expect(result).toEqual({ pois: [] })
    expect(fetchImpl).toHaveBeenCalledWith(
      new URL(CONFIG.newsFeedUrl),
      expect.objectContaining({ redirect: 'manual' }),
    )
  })

  it('throws for an unknown source (a programming error, not a runtime feed failure)', async () => {
    const provider = new WienerLinienDisruptionProvider(CONFIG)
    await expect(provider.fetchRawFeed('not-a-real-source')).rejects.toThrow(/unknown source/)
  })

  it('returns null (never throws) when the underlying fetch fails', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('ECONNRESET'))
    const provider = new WienerLinienDisruptionProvider(CONFIG, fetchImpl)

    await expect(provider.fetchRawFeed('wl_traffic')).resolves.toBeNull()
  })

  it('returns null for a response that is not valid JSON', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('not json', { status: 200 }))
    const provider = new WienerLinienDisruptionProvider(CONFIG, fetchImpl)

    await expect(provider.fetchRawFeed('wl_traffic')).resolves.toBeNull()
  })
})

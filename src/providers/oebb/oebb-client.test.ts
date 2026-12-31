// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest'

import { OebbDisruptionProvider, parseOebbFeedXml } from './oebb-client.js'

const CONFIG = {
  feedUrl:
    'https://www.unsereoebb.at/verkehrsmeldungen~state=vienna~type=baustelle,streckeninfo~.xml',
  connectTimeoutMs: 1000,
  totalTimeoutMs: 1000,
  maxBytes: 1024 * 1024,
}

describe('OebbDisruptionProvider', () => {
  it('declares its provider id and sources', () => {
    const provider = new OebbDisruptionProvider(CONFIG)
    expect(provider.providerId).toBe('oebb')
    expect(provider.sources).toEqual(['oebb'])
  })

  it('fetches and XML-parses the feed from the configured URL', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response('<rss><channel><item><title>x</title></item></channel></rss>', {
        status: 200,
      }),
    )
    const provider = new OebbDisruptionProvider(CONFIG, fetchImpl)

    const result = await provider.fetchRawFeed('oebb')

    expect(result).toEqual({ rss: { channel: { item: [{ title: 'x' }] } } })
    expect(fetchImpl).toHaveBeenCalledWith(
      new URL(CONFIG.feedUrl),
      expect.objectContaining({ redirect: 'manual' }),
    )
  })

  it('throws for an unknown source (a programming error, not a runtime feed failure)', async () => {
    const provider = new OebbDisruptionProvider(CONFIG)
    await expect(provider.fetchRawFeed('not-a-real-source')).rejects.toThrow(/unknown source/)
  })

  it('returns null (never throws) when the underlying fetch fails', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('ECONNRESET'))
    const provider = new OebbDisruptionProvider(CONFIG, fetchImpl)

    await expect(provider.fetchRawFeed('oebb')).resolves.toBeNull()
  })

  it('returns null for a response that is not parseable XML', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('<<<>>>garbage<<<', { status: 200 }))
    const provider = new OebbDisruptionProvider(CONFIG, fetchImpl)

    await expect(provider.fetchRawFeed('oebb')).resolves.toBeNull()
  })
})

describe('parseOebbFeedXml', () => {
  it('forces item/category to arrays regardless of count', () => {
    const parsed = parseOebbFeedXml(
      '<rss><channel><item><title>x</title><category domain="type">baustelle</category></item></channel></rss>',
    )
    expect(parsed).toEqual({
      rss: {
        channel: {
          item: [{ title: 'x', category: [{ '@_domain': 'type', '#text': 'baustelle' }] }],
        },
      },
    })
  })

  it('returns null for XML that fails to parse', () => {
    expect(parseOebbFeedXml('<<<>>>garbage<<<')).toBeNull()
  })
})

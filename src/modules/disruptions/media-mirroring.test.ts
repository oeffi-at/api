// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest'

import { mirrorExternalImages } from './media-mirroring.js'
import type { MediaStoreConfig } from '../../platform/media/media-store.js'

const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const PNG_BYTES = Buffer.from(PNG_1X1_BASE64, 'base64')
const MEDIA_URL_PREFIX = '/v1/media/'

const mediaConfig: MediaStoreConfig = {
  allowedHosts: ['www.wienerlinien.at'],
  connectTimeoutMs: 1000,
  totalTimeoutMs: 1000,
  maxBytes: 1024 * 1024,
}

describe('mirrorExternalImages', () => {
  it('downloads an external image and rewrites its src to the local media URL', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(PNG_BYTES, { status: 200 }))
    const html = '<p>Hallo</p><img src="https://www.wienerlinien.at/news/foo.png" alt="x">'

    const result = await mirrorExternalImages(
      html,
      'news-1',
      mediaConfig,
      MEDIA_URL_PREFIX,
      fetchImpl,
    )

    expect(result.downloaded).toHaveLength(1)
    expect(result.html).toContain(`src="${MEDIA_URL_PREFIX}${result.downloaded[0]?.filename}"`)
    expect(result.html).not.toContain('www.wienerlinien.at')
  })

  it('leaves the src unrewritten when the download fails (disallowed host)', async () => {
    const fetchImpl = vi.fn()
    const html = '<img src="https://evil.example/track.png">'

    const result = await mirrorExternalImages(
      html,
      'news-1',
      mediaConfig,
      MEDIA_URL_PREFIX,
      fetchImpl,
    )

    expect(result.downloaded).toEqual([])
    expect(result.failed).toEqual(['https://evil.example/track.png'])
    expect(result.html).toBe(html)
  })

  it('does not attempt to re-download an image already under the media URL prefix', async () => {
    const fetchImpl = vi.fn()
    const html = `<img src="${MEDIA_URL_PREFIX}already-local.png">`

    const result = await mirrorExternalImages(
      html,
      'news-1',
      mediaConfig,
      MEDIA_URL_PREFIX,
      fetchImpl,
    )

    expect(fetchImpl).not.toHaveBeenCalled()
    expect(result.html).toBe(html)
  })

  it('ignores data: URLs entirely', async () => {
    const fetchImpl = vi.fn()
    const html = '<img src="data:image/png;base64,AAAA">'

    const result = await mirrorExternalImages(
      html,
      'news-1',
      mediaConfig,
      MEDIA_URL_PREFIX,
      fetchImpl,
    )

    expect(fetchImpl).not.toHaveBeenCalled()
    expect(result.downloaded).toEqual([])
  })

  it('handles multiple distinct images in one fragment', async () => {
    // A fresh Response per call — reusing one instance across two fetches
    // would fail with "ReadableStream is locked" once the first call
    // consumes its body.
    const fetchImpl = vi.fn().mockImplementation(() => new Response(PNG_BYTES, { status: 200 }))
    const html =
      '<img src="https://www.wienerlinien.at/a.png"><img src="https://www.wienerlinien.at/b.png">'

    const result = await mirrorExternalImages(
      html,
      'news-1',
      mediaConfig,
      MEDIA_URL_PREFIX,
      fetchImpl,
    )

    expect(result.downloaded).toHaveLength(2)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('returns the html unchanged when there are no images', async () => {
    const fetchImpl = vi.fn()
    const html = '<p>Kein Bild hier.</p>'

    const result = await mirrorExternalImages(
      html,
      'news-1',
      mediaConfig,
      MEDIA_URL_PREFIX,
      fetchImpl,
    )

    expect(result.html).toBe(html)
    expect(result.downloaded).toEqual([])
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

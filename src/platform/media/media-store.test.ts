// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest'

import { downloadMedia } from './media-store.js'
import type { MediaStoreConfig } from './media-store.js'

// A real, minimal 1x1 transparent PNG — needed so file-type's magic-byte
// sniffing genuinely recognizes it (a bare 8-byte signature is not always
// enough; using an actual valid file avoids testing against sniffer
// internals we don't control).
const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const PNG_BYTES = Buffer.from(PNG_1X1_BASE64, 'base64')

const config: MediaStoreConfig = {
  allowedHosts: ['example.com'],
  connectTimeoutMs: 1000,
  totalTimeoutMs: 1000,
  maxBytes: 1024 * 1024,
}

function pngResponse(): Response {
  return new Response(PNG_BYTES, { status: 200 })
}

describe('downloadMedia', () => {
  it('downloads and sniffs a real image, returning its bytes and content type', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(pngResponse())

    const result = await downloadMedia(
      'https://example.com/news/foo.png',
      'news-1',
      config,
      fetchImpl,
    )

    expect(result).not.toBeNull()
    expect(result?.filename).toMatch(/^news-1_[0-9a-f]{8}\.png$/)
    expect(result?.contentType).toBe('image/png')
    expect(result?.bytes.equals(PNG_BYTES)).toBe(true)
  })

  it('sanitizes the owner id used in the filename', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(pngResponse())

    const result = await downloadMedia(
      'https://example.com/news/foo.png',
      '../evil/id with spaces',
      config,
      fetchImpl,
    )

    // Exact underscore run length isn't the point — the point is that no
    // path separator or space survives into the generated filename.
    expect(result?.filename).toMatch(/^[a-zA-Z0-9_-]+\.png$/)
    expect(result?.filename).not.toContain('/')
    expect(result?.filename).not.toContain(' ')
  })

  it('rejects content that is not a recognized image type', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response('not an image, just text', { status: 200 }))

    const result = await downloadMedia(
      'https://example.com/news/fake.png',
      'news-1',
      config,
      fetchImpl,
    )

    expect(result).toBeNull()
  })

  it('returns null when the underlying fetch is rejected by the safe HTTP client (disallowed host)', async () => {
    const fetchImpl = vi.fn()

    const result = await downloadMedia('https://evil.example/x.png', 'news-1', config, fetchImpl)

    expect(result).toBeNull()
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

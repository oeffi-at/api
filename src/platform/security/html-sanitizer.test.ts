// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { sanitize, toPlainText } from './html-sanitizer.js'

/**
 * Ported case-for-case from the legacy tests/HtmlSanitizerTest.php
 * (legacy system) — real XSS payloads, not
 * hypothetical ones.
 */
describe('sanitize — XSS payloads are neutralized', () => {
  it('strips a script tag entirely', () => {
    expect(sanitize('<p>Hi</p><script>alert(1)</script>')).not.toContain('<script')
  })

  it('strips an onerror attribute', () => {
    expect(sanitize('<img src=x onerror=alert(1)>')).not.toContain('onerror')
  })

  it('strips a javascript: href', () => {
    expect(sanitize('<a href="javascript:alert(1)">click</a>')).not.toContain('javascript:')
  })

  it('strips an onclick attribute', () => {
    expect(sanitize('<a href="https://example.com" onclick="evil()">ok</a>')).not.toContain(
      'onclick',
    )
  })

  it('strips an svg tag and its content entirely', () => {
    const out = sanitize('<svg onload=alert(1)><script>alert(2)</script></svg>')
    expect(out).not.toContain('<svg')
    expect(out).not.toContain('onload')
    expect(out).not.toContain('alert(2)')
  })

  it('strips an iframe tag entirely', () => {
    expect(sanitize('<iframe src="https://evil.com"></iframe>')).not.toContain('<iframe')
  })

  it('strips an object tag entirely', () => {
    expect(sanitize('<object data="x"></object>')).not.toContain('<object')
  })

  it('strips an embed tag entirely', () => {
    expect(sanitize('<embed src="x">')).not.toContain('<embed')
  })

  it('strips a style attribute', () => {
    expect(sanitize('<p style="background:url(javascript:alert(1))">x</p>')).not.toContain('style=')
  })

  it('strips a style tag and its content entirely', () => {
    expect(sanitize('<style>body{display:none}</style><p>x</p>')).not.toContain('<style')
  })

  it('strips a data: img src', () => {
    expect(sanitize('<img src="data:text/html;base64,PHNjcmlwdD4=">')).not.toContain('data:')
  })

  it('strips a vbscript: href', () => {
    expect(sanitize('<a href="vbscript:alert(1)">x</a>')).not.toContain('vbscript:')
  })

  it('strips a protocol-relative img src', () => {
    expect(sanitize('<img src="//evil.example/track.png">')).not.toContain('evil.example')
  })

  it('unwraps a disallowed-but-harmless tag while keeping its text', () => {
    // <div> is neither in the allowlist nor in STRIP_WITH_CONTENT — its
    // *content* survives (unwrapped), unlike <script>/<svg>/etc.
    expect(sanitize('<div>kept text</div>')).toContain('kept text')
    expect(sanitize('<div>kept text</div>')).not.toContain('<div')
  })
})

describe('sanitize — allowed content is preserved', () => {
  it('preserves allowed formatting tags', () => {
    expect(sanitize('<p>Hallo <b>Welt</b></p>')).toContain('<b>Welt</b>')
  })

  it('preserves a safe absolute https href and enforces rel=noopener', () => {
    const out = sanitize('<a href="https://example.com">click</a>')
    expect(out).toContain('href="https://example.com"')
    expect(out).toContain('rel="noopener')
    expect(out).toContain('target="_blank"')
  })

  it('preserves an image from the configured own media host', () => {
    const out = sanitize(
      '<img src="https://api.xn--ffi-rna.at/media/foo.png" alt="x">',
      'https://api.xn--ffi-rna.at/media/',
    )
    expect(out).toContain('src="https://api.xn--ffi-rna.at/media/foo.png"')
  })

  it('preserves an already-mirrored relative /v1/media/ src regardless of allowedImageUrlPrefix', () => {
    // MEDIA_URL_PREFIX is relative ('/v1/media/', see env.ts) — a
    // successfully re-mirrored image's src is already a relative path by
    // the time it reaches sanitize(), which isAllowedImageUrl allows
    // unconditionally via its `url.startsWith('/')` branch, independent of
    // whatever allowedImageUrlPrefix the caller passes.
    const out = sanitize(
      '<img src="/v1/media/foo_abcd1234.jpg" alt="Skizze">',
      'https://api.xn--ffi-rna.at/media/',
    )
    expect(out).toContain('src="/v1/media/foo_abcd1234.jpg"')
  })

  it('preserves an image from the ALLOWED_IMAGE_HOSTS allowlist even without a matching prefix', () => {
    const out = sanitize(
      '<img src="https://www.unsereoebb.at/news/foo.jpg">',
      'https://api.xn--ffi-rna.at/media/',
    )
    expect(out).toContain('src="https://www.unsereoebb.at/news/foo.jpg"')
  })

  it('rejects an arbitrary remote image host (no hotlinking) but keeps the tag', () => {
    const out = sanitize(
      '<img src="https://evil.com/track.png">',
      'https://api.xn--ffi-rna.at/media/',
    )
    expect(out).not.toContain('evil.com')
  })

  it('treats null/empty input as empty output', () => {
    expect(sanitize(null)).toBe('')
    expect(sanitize(undefined)).toBe('')
    expect(sanitize('   ')).toBe('')
  })
})

describe('toPlainText', () => {
  it('strips all tags and script content, keeps visible text', () => {
    const plain = toPlainText('<p>Hallo <b>Welt</b></p><script>alert(1)</script>')
    expect(plain).not.toContain('<')
    expect(plain).not.toContain('alert(1)')
    expect(plain).toContain('Hallo Welt')
  })

  it('converts block/line-break elements to newlines', () => {
    const plain = toPlainText('<p>Erste Zeile</p><p>Zweite Zeile</p>')
    expect(plain.split('\n')).toEqual(['Erste Zeile', 'Zweite Zeile'])
  })

  it('decodes HTML entities', () => {
    expect(toPlainText('<p>Stra&szlig;enbahn &amp; Bus</p>')).toBe('Straßenbahn & Bus')
  })

  it('treats null/empty input as empty output', () => {
    expect(toPlainText(null)).toBe('')
    expect(toPlainText(undefined)).toBe('')
    expect(toPlainText('   ')).toBe('')
  })
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

// Named import: since he 2.0 the package is ESM-only (`src/he.mjs`) and has
// no default export. Verified under real Node ESM (`tsx`), not only Vitest.
import { decode as decodeHtmlEntities } from 'he'
import sanitizeHtml from 'sanitize-html'

/**
 * Sanitizes feed-supplied HTML (Wiener Linien description fields) before it
 * is stored as `description_html` and served to the frontend. Behavioral
 * port of libs/Security/HtmlSanitizer.php (see ARCHITECTURE.md §5) — same allowlist, same URL/scheme rules, same
 * forced link `rel`/`target` — but implemented against `sanitize-html`
 * (an actively-maintained, widely-used allowlist sanitizer) rather than
 * legacy's hand-rolled DOMDocument walk. A hand-rolled HTML parser/
 * sanitizer is exactly the kind of security-critical code this rebuild
 * should not reinvent; `sanitize-html` (zero heavy DOM dependency, small
 * footprint — fits "geringer RAM-Verbrauch") is the standard tool for this
 * exact problem in Node.
 *
 * `toPlainText` is kept regex-based (matching legacy's own approach for
 * that function specifically — legacy's toPlainText is NOT DOMDocument-based
 * either) plus `he` for correct HTML entity decoding.
 */

const ALLOWED_TAGS = ['p', 'br', 'b', 'strong', 'i', 'em', 'u', 'ul', 'ol', 'li', 'a', 'img']

/** Tags whose content (not just the tag) is discarded entirely — never meant for display, or actively dangerous. */
const STRIP_WITH_CONTENT = [
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'svg',
  'noscript',
  'template',
  'link',
  'meta',
  'head',
]

/**
 * Hosts allowed for `<img src>` in addition to the caller-supplied own
 * media URL prefix (e.g. ÖBB images that are not locally mirrored). No
 * arbitrary remote hotlinking from unknown hosts.
 */
const ALLOWED_IMAGE_HOSTS = ['unsereoebb.at', 'www.unsereoebb.at']

function isAllowedImageUrl(url: string, allowedImageUrlPrefix?: string | null): boolean {
  // Protocol-relative ("//host/...") is never allowed — avoids scheme
  // confusion, matches legacy's explicit rejection.
  if (url.startsWith('//')) {
    return false
  }
  // A relative path (e.g. our own media URL prefix as a path) is always fine.
  if (url.startsWith('/')) {
    return true
  }
  if (allowedImageUrlPrefix && url.startsWith(allowedImageUrlPrefix)) {
    return true
  }

  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false
    }
    return ALLOWED_IMAGE_HOSTS.includes(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

/**
 * Sanitizes an HTML fragment: tag/attribute allowlist, strict URL
 * validation, `<img src>` restricted to `allowedImageUrlPrefix` (typically
 * our own /v1/media/ prefix) or ALLOWED_IMAGE_HOSTS, links always get a
 * safe `rel`/`target`.
 *
 * @param allowedImageUrlPrefix if set, `<img src>` URLs must start with
 *        this prefix (or match ALLOWED_IMAGE_HOSTS) — other image URLs are
 *        dropped, not just the whole tag (matches legacy: the `<img>`
 *        survives without a `src` rather than disappearing).
 */
export function sanitize(
  html: string | null | undefined,
  allowedImageUrlPrefix?: string | null,
): string {
  if (html === null || html === undefined || html.trim() === '') {
    return ''
  }

  const cleaned = sanitizeHtml(html, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: {
      a: ['href', 'rel', 'target'],
      img: ['src', 'alt'],
    },
    allowedSchemes: ['http', 'https'],
    allowProtocolRelative: false,
    nonTextTags: STRIP_WITH_CONTENT,
    disallowedTagsMode: 'discard',
    transformTags: {
      a: (tagName, attribs) => {
        if (attribs.href) {
          return {
            tagName,
            attribs: { ...attribs, rel: 'noopener noreferrer nofollow', target: '_blank' },
          }
        }
        return { tagName, attribs }
      },
      img: (tagName, attribs) => {
        if (!attribs.src || !isAllowedImageUrl(attribs.src, allowedImageUrlPrefix)) {
          const { src: _dropped, ...rest } = attribs
          return { tagName, attribs: rest }
        }
        return { tagName, attribs }
      },
    },
  })

  return cleaned.trim()
}

const STRIP_WITH_CONTENT_PATTERNS = STRIP_WITH_CONTENT.map(
  (tag) => new RegExp(`<${tag}\\b[^>]*>.*?</${tag}>`, 'gis'),
)
const BLOCK_BREAK_PATTERN = /<(br|\/p|\/li|\/div|\/tr)\s*\/?>/gi
const ANY_TAG_PATTERN = /<[^>]+>/g

/**
 * Converts an HTML fragment to plain text for the `description` field:
 * block/line-break elements become newlines, all tags are stripped, HTML
 * entities are decoded, and whitespace/blank lines are normalized.
 */
export function toPlainText(html: string | null | undefined): string {
  if (html === null || html === undefined || html.trim() === '') {
    return ''
  }

  let withoutDangerousContent = html
  for (const pattern of STRIP_WITH_CONTENT_PATTERNS) {
    withoutDangerousContent = withoutDangerousContent.replace(pattern, '')
  }

  const withBreaks = withoutDangerousContent.replace(BLOCK_BREAK_PATTERN, '\n')
  const stripped = withBreaks.replace(ANY_TAG_PATTERN, '')
  const decoded = decodeHtmlEntities(stripped)

  const lines = decoded
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')

  return lines.join('\n').trim()
}

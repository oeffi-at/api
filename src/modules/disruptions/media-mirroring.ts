// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { downloadMedia } from '../../platform/media/media-store.js'
import type { MediaStoreConfig } from '../../platform/media/media-store.js'

/**
 * Downloads and locally mirrors every externally-hosted `<img src>` found
 * in a news item's raw HTML, rewriting each successfully-downloaded URL to
 * our own `mediaUrlPrefix` — port of import_news.php's
 * download_news_media(), which the legacy
 * caller runs BEFORE storing/sanitizing the description. This function
 * must therefore run before modules/disruptions/normalizer.ts's
 * sanitize() call, so the final `allowedImageUrlPrefix` check has
 * already-local URLs to allow.
 *
 * Only ever called for entries the caller has identified as news-eligible
 * (category 13296 — see domain/category-scope.ts's
 * isNewsDisplayCategory), matching legacy's `if ($category_id === 13296)`
 * gate. A single failed image download is not an error for the caller —
 * that `<img>`'s `src` is simply left unrewritten (and will therefore be
 * dropped by the sanitizer's host allowlist check afterward, same
 * end-to-end outcome as legacy: no arbitrary remote hotlinking survives).
 *
 * The `<img src="...">` extraction below is a plain regex, not a DOM
 * parse — safe here because its only job is to decide *which URLs to
 * attempt downloading*; it is not a security boundary. The real,
 * security-relevant HTML sanitization still happens afterward in
 * platform/security/html-sanitizer.ts regardless of what this function
 * does or misses.
 */

const IMG_SRC_PATTERN = /<img[^>]+src=["']([^"']+)["'][^>]*>/gi

export interface MirroredMedia {
  filename: string
  sourceUrl: string
  bytes: Buffer
  contentType: string
}

export interface MediaMirrorResult {
  html: string
  downloaded: MirroredMedia[]
  /** Candidate URLs that failed to download (disallowed host, timeout, over the byte cap, …) — surfaced so callers can log/monitor a source silently going dark, e.g. a feed switching image hosts (see MEDIA_ALLOWED_HOSTS's history in env.ts). */
  failed: string[]
}

export async function mirrorExternalImages(
  html: string,
  ownerId: string,
  mediaConfig: MediaStoreConfig,
  mediaUrlPrefix: string,
  fetchImpl?: typeof fetch,
): Promise<MediaMirrorResult> {
  const candidates = new Set<string>()
  for (const match of html.matchAll(IMG_SRC_PATTERN)) {
    const src = match[1]
    if (src && !src.startsWith(mediaUrlPrefix) && !src.startsWith('data:')) {
      candidates.add(src)
    }
  }

  let rewritten = html
  const downloaded: MirroredMedia[] = []
  const failed: string[] = []

  for (const src of candidates) {
    const result = await downloadMedia(src, ownerId, mediaConfig, fetchImpl)
    if (result) {
      downloaded.push({
        filename: result.filename,
        sourceUrl: src,
        bytes: result.bytes,
        contentType: result.contentType,
      })
      rewritten = rewritten.split(src).join(mediaUrlPrefix + result.filename)
    } else {
      failed.push(src)
    }
  }

  return { html: rewritten, downloaded, failed }
}

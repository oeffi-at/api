// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto'

import { fileTypeFromBuffer } from 'file-type'

import { safeFetch } from '../http/safe-http-client.js'

/**
 * Downloads and validates Wiener Linien news images for re-serving via
 * GET /v1/media/{file} instead of hotlinking the original host from the
 * frontend (the frontend's CSP only permits
 * image requests to its own configured API origin). Behavioral port of
 * import_news.php's download_news_media() / api/media/index.php — the
 * actual bytes are persisted by the caller into `disruption_media`
 * (modules/disruptions/disruptions-repository.ts's persistMedia), not
 * written to local disk (see migration 20260917100000).
 *
 * The real content type is always sniffed from the downloaded bytes via
 * `file-type` (magic-byte detection) — never trusted from the source
 * URL's extension or any server-supplied Content-Type header, matching
 * legacy's finfo-based check. SVG is deliberately excluded (can embed
 * scripts); only png/jpeg/gif/webp are accepted.
 */

const ALLOWED_MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
}

export interface MediaStoreConfig {
  allowedHosts: string[]
  maxBytes: number
  connectTimeoutMs: number
  totalTimeoutMs: number
}

export interface DownloadedMedia {
  filename: string
  bytes: Buffer
  contentType: string
}

function sanitizeIdForFilename(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '_')
}

/** Short, stable, content-free cache key derived from the source URL (not a security boundary — just avoids re-downloading the identical URL under a fresh random name every import). */
function urlCacheKey(sourceUrl: string): string {
  return createHash('sha256').update(sourceUrl).digest('hex').slice(0, 8)
}

/**
 * Downloads a single remote image via safeFetch (SSRF-hardened, host
 * allowlist, byte cap) and validates its real content type by sniffing the
 * downloaded bytes. Returns null on any failure — callers treat that as
 * "skip this one image, keep the rest of the import going" (a single bad
 * image must never abort an import).
 *
 * @param ownerId the owning disruption's external id (WL `name`/`wl_id`),
 *        used only to make the filename recognizable — not a security
 *        boundary (sanitized before use).
 */
export async function downloadMedia(
  sourceUrl: string,
  ownerId: string,
  config: MediaStoreConfig,
  fetchImpl?: typeof fetch,
): Promise<DownloadedMedia | null> {
  const result = await safeFetch(
    sourceUrl,
    {
      allowedHosts: config.allowedHosts,
      connectTimeoutMs: config.connectTimeoutMs,
      totalTimeoutMs: config.totalTimeoutMs,
      maxBytes: config.maxBytes,
    },
    fetchImpl,
  )
  if (!result) {
    return null
  }

  const detected = await fileTypeFromBuffer(result.body)
  const ext = detected ? ALLOWED_MIME_TO_EXT[detected.mime] : undefined
  if (!ext || !detected) {
    return null
  }

  const filename = `${sanitizeIdForFilename(ownerId)}_${urlCacheKey(sourceUrl)}.${ext}`
  return { filename, bytes: Buffer.from(result.body), contentType: detected.mime }
}

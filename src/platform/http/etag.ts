// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto'
import type { Context } from 'hono'

/**
 * Schwaches ETag über den JSON-Inhalt einer Antwort (ADR-0051). Schwach, weil
 * die Antwort danach noch komprimiert wird (hono/compress) und die Bytes
 * damit nicht gleich bleiben müssen.
 */
export function weakJsonEtag(value: unknown): string {
  const hash = createHash('sha256').update(JSON.stringify(value)).digest('base64url').slice(0, 27)
  return `W/"${hash}"`
}

/** Ob einer der Werte aus `If-None-Match` (Liste, schwach oder stark, `*`) dem ETag entspricht. */
export function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false
  const bare = (value: string) => value.trim().replace(/^W\//, '')
  return header.split(',').some((value) => value.trim() === '*' || bare(value) === bare(etag))
}

/**
 * Setzt `ETag` und `Cache-Control: public, max-age=0, must-revalidate` und
 * gibt bei passendem `If-None-Match` eine 304-Antwort ohne Body zurück,
 * sonst `null` (dann antwortet der Aufrufer wie gewohnt).
 */
export function notModified(c: Context, etag: string): Response | null {
  c.header('ETag', etag)
  c.header('Cache-Control', 'public, max-age=0, must-revalidate')
  return matchesIfNoneMatch(c.req.header('If-None-Match'), etag) ? c.body(null, 304) : null
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto'

/**
 * The translation cache's own source identity (ADR-0034) — deliberately
 * NOT disruptions.content_hash, which covers times/status/category and
 * would make every end-time refresh look like new text.
 *
 * Normalization is conservative on purpose: Unicode NFC (the same visible
 * text in composed vs. decomposed form), line endings to LF, outer trim.
 * No inner whitespace collapsing, no case folding — two texts that differ
 * in anything a reader could see must never share a translation.
 */
export function normalizeSourceText(text: string): string {
  return text.normalize('NFC').replace(/\r\n?/g, '\n').trim()
}

export function hashNormalizedSource(normalized: string): string {
  return createHash('sha256').update(normalized, 'utf-8').digest('hex')
}

export function computeSourceHash(text: string): string {
  return hashNormalizedSource(normalizeSourceText(text))
}

/**
 * A stored row is only usable when its own source text still hashes to its
 * key AND is exactly the text being looked up — protects against a
 * corrupted or hand-edited row ever being served for a different source.
 */
export function isConsistentSource(
  row: { source_text: string; source_hash: string },
  normalizedLookupText: string,
): boolean {
  return (
    row.source_text === normalizedLookupText &&
    hashNormalizedSource(row.source_text) === row.source_hash.trim()
  )
}

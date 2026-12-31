// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'

import type { DB, TranslationReviewStatus } from '../../../platform/database/types.js'
import { computeSourceHash, normalizeSourceText } from '../../translations/domain/source-hash.js'
import {
  cacheKeyOf,
  findCacheRows,
  loadWatermark,
  resolveCacheEntry,
} from '../../translations/translation-cache-repository.js'
import type {
  CacheLookupKey,
  ResolvedEntry,
  TranslationCacheRow,
} from '../../translations/translation-cache-repository.js'
import { isEligibleOrigin, loadCurrentTextOrigins } from './text-origins.js'
import type { TextOrigin } from './text-origins.js'

/**
 * Read side of machine translation (ADR-0034): attaches stored English
 * translations to disruptions that are about to be served. Never calls a
 * translator. Batched per page — one cache query, and only when that finds
 * something, one origin query plus the watermark lookup.
 *
 * A translation is only ever attached if it belongs to EXACTLY the German
 * text being shown: it is looked up by the hash of the current text (and
 * the stored source text must equal it), so an outdated translation of an
 * earlier text cannot match. The current title and body are all-or-
 * nothing, and the current text must itself be post-activation (the same
 * eligibility rule the job uses) — identical pre-feature text elsewhere in
 * the archive does not get a translation just because the cache happens to
 * hold one.
 */

export const TRANSLATION_SOURCE_LANGUAGE = 'de'
export const PUBLIC_TRANSLATION_LANGUAGE = 'en'

export interface TranslationProvenanceDto {
  provider: string
  reviewStatus: TranslationReviewStatus
  qualityStatus: 'active' | 'flagged'
  generatedAt: string
}

export interface CurrentTranslationDto {
  title: string
  /** Final sanitized English HTML — plain-text `description` is derived from it at the API edge. */
  descriptionHtml: string
  provenance: TranslationProvenanceDto
}

export type TranslationAvailability = 'available' | 'unavailable' | 'withdrawn'

export interface CurrentTranslationState {
  en?: CurrentTranslationDto
  availability: TranslationAvailability
}

export interface HistoryTranslationDto {
  description: string
  provenance: TranslationProvenanceDto
}

export const UNAVAILABLE: CurrentTranslationState = { availability: 'unavailable' }

/**
 * An elevator outage's title is as a rule just the station name, and
 * station names never go to the translator (ADR-0034 §11): its English
 * title is the German one verbatim, only the body is translated.
 */
export function isTitleTranslated(kind: string): boolean {
  return kind !== 'elevator'
}

function provenanceOf(row: TranslationCacheRow): TranslationProvenanceDto {
  return {
    provider: row.translation_provider,
    reviewStatus: row.review_status,
    qualityStatus: row.quality_status === 'flagged' ? 'flagged' : 'active',
    generatedAt: row.generated_at.toISOString(),
  }
}

/** The weakest review of the parts wins — one machine-only part makes the whole pair "machine". */
function combineProvenance(rows: TranslationCacheRow[]): TranslationProvenanceDto {
  const parts = rows.map(provenanceOf)
  const reviewStatus: TranslationReviewStatus = parts.some((p) => p.reviewStatus === 'machine')
    ? 'machine'
    : parts.some((p) => p.reviewStatus === 'human_edited')
      ? 'human_edited'
      : 'human_reviewed'
  return {
    provider: parts[0]!.provider,
    reviewStatus,
    qualityStatus: parts.some((p) => p.qualityStatus === 'flagged') ? 'flagged' : 'active',
    generatedAt: parts
      .map((p) => p.generatedAt)
      .sort()
      .at(-1)!,
  }
}

interface Part {
  key: CacheLookupKey
  empty: boolean
}

function partOf(format: 'text' | 'html', text: string): Part {
  const normalizedText = normalizeSourceText(text)
  return {
    key: { format, sourceHash: computeSourceHash(text), normalizedText },
    empty: normalizedText === '',
  }
}

function resolvePart(
  part: Part,
  rows: Map<string, TranslationCacheRow[]>,
): ResolvedEntry | 'empty' {
  if (part.empty) {
    return 'empty'
  }
  return resolveCacheEntry(rows.get(cacheKeyOf(part.key.format, part.key.sourceHash)))
}

export interface CurrentTextRow {
  id: number | string
  kind: string
  title: string
  descriptionHtml: string
}

/** Keyed by `String(disruption id)`. Rows without a stored translation map to `UNAVAILABLE`. */
export async function loadCurrentTranslations(
  db: Kysely<DB>,
  rows: CurrentTextRow[],
): Promise<Map<string, CurrentTranslationState>> {
  const result = new Map<string, CurrentTranslationState>()
  if (rows.length === 0) {
    return result
  }

  const parts = rows.map((row) => ({
    row,
    title: isTitleTranslated(row.kind) ? partOf('text', row.title) : null,
    body: partOf('html', row.descriptionHtml),
  }))
  const cacheRows = await findCacheRows(db, {
    sourceLanguage: TRANSLATION_SOURCE_LANGUAGE,
    targetLanguage: PUBLIC_TRANSLATION_LANGUAGE,
    keys: parts.flatMap(({ title, body }) =>
      [title, body]
        .filter((part): part is Part => part !== null && !part.empty)
        .map((part) => part.key),
    ),
  })

  const candidates: Array<{
    id: string
    state: CurrentTranslationState
  }> = []
  for (const { row, title, body } of parts) {
    const bodyEntry = resolvePart(body, cacheRows)
    const id = String(row.id)
    if (title === null) {
      // Untranslated title: the body alone decides, and without a body
      // there is nothing translated to serve.
      if (bodyEntry === 'empty' || bodyEntry.status === 'missing') {
        result.set(id, UNAVAILABLE)
      } else if (bodyEntry.status === 'suppressed') {
        candidates.push({ id, state: { availability: 'withdrawn' } })
      } else {
        candidates.push({
          id,
          state: {
            availability: 'available',
            en: {
              title: row.title,
              descriptionHtml: bodyEntry.row.translated_text,
              provenance: provenanceOf(bodyEntry.row),
            },
          },
        })
      }
      continue
    }
    const titleEntry = resolvePart(title, cacheRows)
    if (titleEntry === 'empty' || titleEntry.status === 'missing') {
      result.set(id, UNAVAILABLE)
      continue
    }
    if (bodyEntry !== 'empty' && bodyEntry.status === 'missing') {
      result.set(id, UNAVAILABLE)
      continue
    }
    if (
      titleEntry.status === 'suppressed' ||
      (bodyEntry !== 'empty' && bodyEntry.status === 'suppressed')
    ) {
      candidates.push({ id, state: { availability: 'withdrawn' } })
      continue
    }
    const servedRows = [titleEntry.row, ...(bodyEntry === 'empty' ? [] : [bodyEntry.row])]
    candidates.push({
      id,
      state: {
        availability: 'available',
        en: {
          title: titleEntry.row.translated_text,
          descriptionHtml: bodyEntry === 'empty' ? '' : bodyEntry.row.translated_text,
          provenance: combineProvenance(servedRows),
        },
      },
    })
  }

  if (candidates.length > 0) {
    const watermark = await loadWatermark(db, PUBLIC_TRANSLATION_LANGUAGE)
    const origins =
      watermark === null
        ? new Map<string, TextOrigin>()
        : await loadCurrentTextOrigins(
            db,
            candidates.map((c) => c.id),
          )
    for (const candidate of candidates) {
      const origin = origins.get(candidate.id)
      result.set(
        candidate.id,
        origin && isEligibleOrigin(origin, watermark) ? candidate.state : UNAVAILABLE,
      )
    }
  }
  return result
}

export interface HistoryTextEntry {
  /** Opaque correlation key chosen by the caller. */
  ref: string
  description: string
  /** Whether this entry's text originates after activation (see text-origins.ts). */
  eligible: boolean
}

/** One cache query for all eligible history entries; suppressed, missing or ineligible entries are simply absent. */
export async function loadHistoryTranslations(
  db: Kysely<DB>,
  entries: HistoryTextEntry[],
): Promise<Map<string, HistoryTranslationDto>> {
  const result = new Map<string, HistoryTranslationDto>()
  const eligible = entries
    .filter((entry) => entry.eligible)
    .map((entry) => ({ entry, part: partOf('text', entry.description) }))
    .filter(({ part }) => !part.empty)
  if (eligible.length === 0) {
    return result
  }
  const cacheRows = await findCacheRows(db, {
    sourceLanguage: TRANSLATION_SOURCE_LANGUAGE,
    targetLanguage: PUBLIC_TRANSLATION_LANGUAGE,
    keys: eligible.map(({ part }) => part.key),
  })
  for (const { entry, part } of eligible) {
    const resolved = resolvePart(part, cacheRows)
    if (resolved !== 'empty' && resolved.status === 'available') {
      result.set(entry.ref, {
        description: resolved.row.translated_text,
        provenance: provenanceOf(resolved.row),
      })
    }
  }
  return result
}

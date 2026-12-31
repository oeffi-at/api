// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'

import type { DB } from '../../../platform/database/types.js'
import { computeSourceHash, normalizeSourceText } from '../../translations/domain/source-hash.js'
import { cacheKeyOf, findCacheRows } from '../../translations/translation-cache-repository.js'
import type {
  CacheLookupKey,
  TranslationCacheRow,
} from '../../translations/translation-cache-repository.js'
import { PUBLIC_TRANSLATION_LANGUAGE, TRANSLATION_SOURCE_LANGUAGE } from './translations-read.js'

/**
 * Admin CLI helper (ADR-0034): every stored translation row that matches
 * a disruption's current title/body or one of its history texts — what an
 * operator needs to act on a "report translation issue" for a public id.
 */
export async function findTranslationRowsForDisruption(
  db: Kysely<DB>,
  publicId: string,
): Promise<{ current: TranslationCacheRow[]; history: TranslationCacheRow[] } | null> {
  const disruption = await db
    .selectFrom('disruptions')
    .select(['id', 'title', 'description_html'])
    .where('public_id', '=', publicId)
    .executeTakeFirst()
  if (!disruption) {
    return null
  }
  const versions = await db
    .selectFrom('disruption_versions')
    .select('description')
    .where('disruption_id', '=', disruption.id)
    .execute()

  const keyOf = (format: 'text' | 'html', text: string): CacheLookupKey => ({
    format,
    sourceHash: computeSourceHash(text),
    normalizedText: normalizeSourceText(text),
  })
  const currentKeys = [keyOf('text', disruption.title), keyOf('html', disruption.description_html)]
  const historyKeys = [...new Set(versions.map((v) => v.description))].map((text) =>
    keyOf('text', text),
  )
  const rows = await findCacheRows(db, {
    sourceLanguage: TRANSLATION_SOURCE_LANGUAGE,
    targetLanguage: PUBLIC_TRANSLATION_LANGUAGE,
    keys: [...currentKeys, ...historyKeys],
  })
  const pick = (keys: CacheLookupKey[]) =>
    keys.flatMap((key) => rows.get(cacheKeyOf(key.format, key.sourceHash)) ?? [])
  return { current: pick(currentKeys), history: pick(historyKeys) }
}

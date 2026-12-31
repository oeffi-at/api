// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely, Selectable } from 'kysely'

import type {
  DB,
  TranslationCacheTable,
  TranslationFormatValue,
  TranslationQualityStatus,
  TranslationReviewStatus,
} from '../../platform/database/types.js'
import { isConsistentSource } from './domain/source-hash.js'

/**
 * The global translation cache (ADR-0034) — not tied to one disruption or
 * one transit provider: identical German text anywhere shares one entry.
 * Rows are never overwritten by a machine run (`ON CONFLICT DO NOTHING`),
 * which is what protects human edits and suppressions.
 */

export type TranslationCacheRow = Selectable<TranslationCacheTable>

export interface CacheLookupKey {
  format: TranslationFormatValue
  sourceHash: string
  /** Normalized source text — see isConsistentSource. */
  normalizedText: string
}

export function cacheKeyOf(format: TranslationFormatValue, sourceHash: string): string {
  return `${format}:${sourceHash}`
}

/**
 * All rows for the given keys, any translation provider and any policy
 * version, in one query. Rows whose stored source does not match the
 * looked-up text exactly are dropped (and reported via `onInconsistent`).
 */
export async function findCacheRows(
  db: Kysely<DB>,
  params: { sourceLanguage: string; targetLanguage: string; keys: CacheLookupKey[] },
  onInconsistent?: (row: TranslationCacheRow) => void,
): Promise<Map<string, TranslationCacheRow[]>> {
  const byKey = new Map<string, TranslationCacheRow[]>()
  if (params.keys.length === 0) {
    return byKey
  }
  const expected = new Map(params.keys.map((key) => [cacheKeyOf(key.format, key.sourceHash), key]))
  const hashes = [...new Set(params.keys.map((key) => key.sourceHash))]
  const rows = await db
    .selectFrom('translation_cache')
    .selectAll()
    .where('source_language', '=', params.sourceLanguage)
    .where('target_language', '=', params.targetLanguage)
    .where('source_hash', 'in', hashes)
    .execute()

  for (const row of rows) {
    const key = cacheKeyOf(row.format, row.source_hash.trim())
    const lookup = expected.get(key)
    if (!lookup) {
      continue
    }
    if (!isConsistentSource(row, lookup.normalizedText)) {
      onInconsistent?.(row)
      continue
    }
    const list = byKey.get(key) ?? []
    list.push(row)
    byKey.set(key, list)
  }
  return byKey
}

const REVIEW_RANK: Record<TranslationReviewStatus, number> = {
  human_edited: 2,
  human_reviewed: 1,
  machine: 0,
}

export type ResolvedEntry =
  | { status: 'available'; row: TranslationCacheRow }
  | { status: 'suppressed' }
  | { status: 'missing' }

/**
 * Which of several rows for the same source is authoritative: a human
 * decision over a machine one, then the newest policy, then the most
 * recently updated. If that row is suppressed, nothing is served — an
 * older row for the same source is never used as a fallback.
 */
export function resolveCacheEntry(rows: TranslationCacheRow[] | undefined): ResolvedEntry {
  if (!rows || rows.length === 0) {
    return { status: 'missing' }
  }
  const [winner] = [...rows].sort(
    (a, b) =>
      REVIEW_RANK[b.review_status] - REVIEW_RANK[a.review_status] ||
      b.policy_version - a.policy_version ||
      b.updated_at.getTime() - a.updated_at.getTime() ||
      b.id - a.id,
  )
  if (!winner || winner.quality_status === 'suppressed') {
    return { status: 'suppressed' }
  }
  return { status: 'available', row: winner }
}

export interface NewMachineTranslation {
  translationProvider: string
  policyVersion: number
  sourceLanguage: string
  targetLanguage: string
  format: TranslationFormatValue
  sourceHash: string
  sourceText: string
  translatedText: string
  sourceCharCount: number
}

/** Inserts machine results; an existing row for the same key always wins. Returns the number actually inserted. */
export async function insertMachineTranslations(
  db: Kysely<DB>,
  translations: NewMachineTranslation[],
): Promise<number> {
  if (translations.length === 0) {
    return 0
  }
  const inserted = await db
    .insertInto('translation_cache')
    .values(
      translations.map((t) => ({
        translation_provider: t.translationProvider,
        policy_version: t.policyVersion,
        source_language: t.sourceLanguage,
        target_language: t.targetLanguage,
        format: t.format,
        source_hash: t.sourceHash,
        source_text: t.sourceText,
        translated_text: t.translatedText,
        machine_translated_text: t.translatedText,
        source_char_count: t.sourceCharCount,
      })),
    )
    .onConflict((oc) => oc.doNothing())
    .returning('id')
    .execute()
  return inserted.length
}

// ── Eligibility watermark ─────────────────────────────────────────────

export interface TranslationWatermark {
  firstEligibleVersionId: number
  activatedAt: Date
}

export async function loadWatermark(
  db: Kysely<DB>,
  targetLanguage: string,
): Promise<TranslationWatermark | null> {
  const row = await db
    .selectFrom('translation_watermarks')
    .select(['first_eligible_version_id', 'activated_at'])
    .where('target_language', '=', targetLanguage)
    .executeTakeFirst()
  return row
    ? {
        firstEligibleVersionId: Number(row.first_eligible_version_id),
        activatedAt: row.activated_at,
      }
    : null
}

/**
 * Sets the "only new data" boundary exactly once per target language:
 * every disruption_versions row that already exists at activation is
 * pre-feature, forever. Never moves afterwards — not on restart, not on a
 * policy bump, not on disable/re-enable.
 */
export async function ensureWatermark(
  db: Kysely<DB>,
  targetLanguage: string,
): Promise<{ watermark: TranslationWatermark; created: boolean }> {
  const inserted = await sql<{ target_language: string }>`
    INSERT INTO translation_watermarks (target_language, first_eligible_version_id, activated_at)
    SELECT ${targetLanguage}, coalesce(max(id), 0) + 1, now() FROM disruption_versions
    ON CONFLICT (target_language) DO NOTHING
    RETURNING target_language
  `.execute(db)
  const watermark = await loadWatermark(db, targetLanguage)
  if (!watermark) {
    throw new Error(`translation watermark for ${targetLanguage} missing after insert`)
  }
  return { watermark, created: inserted.rows.length > 0 }
}

// ── Input-specific failures ───────────────────────────────────────────

export const MAX_FAILURES_BEFORE_COOLDOWN = 3
export const FAILURE_COOLDOWN_DAYS = 7

export async function findBlockedSourceKeys(
  db: Kysely<DB>,
  params: { sourceLanguage: string; targetLanguage: string; hashes: string[] },
): Promise<Set<string>> {
  if (params.hashes.length === 0) {
    return new Set()
  }
  const rows = await db
    .selectFrom('translation_failures')
    .select(['format', 'source_hash'])
    .where('source_language', '=', params.sourceLanguage)
    .where('target_language', '=', params.targetLanguage)
    .where('source_hash', 'in', [...new Set(params.hashes)])
    .where('failure_count', '>=', MAX_FAILURES_BEFORE_COOLDOWN)
    .where(
      'last_failed_at',
      '>',
      sql<Date>`now() - make_interval(days => ${FAILURE_COOLDOWN_DAYS})`,
    )
    .execute()
  return new Set(rows.map((row) => cacheKeyOf(row.format, row.source_hash.trim())))
}

export async function recordFailure(
  db: Kysely<DB>,
  params: {
    sourceLanguage: string
    targetLanguage: string
    format: TranslationFormatValue
    sourceHash: string
    reason: string
  },
): Promise<void> {
  await db
    .insertInto('translation_failures')
    .values({
      source_language: params.sourceLanguage,
      target_language: params.targetLanguage,
      format: params.format,
      source_hash: params.sourceHash,
      last_reason: params.reason,
    })
    .onConflict((oc) =>
      oc.columns(['source_language', 'target_language', 'format', 'source_hash']).doUpdateSet({
        // After a finished cooldown the count starts over instead of
        // blocking the text again on its very next failure.
        failure_count: sql<number>`CASE WHEN translation_failures.last_failed_at < now() - make_interval(days => ${FAILURE_COOLDOWN_DAYS}) THEN 1 ELSE translation_failures.failure_count + 1 END`,
        last_failed_at: sql<Date>`now()`,
        last_reason: params.reason,
      }),
    )
    .execute()
}

// ── Daily usage (UTC day) ─────────────────────────────────────────────

export async function loadUsageToday(db: Kysely<DB>, translationProvider: string): Promise<number> {
  const row = await db
    .selectFrom('translation_usage')
    .select('chars_sent')
    .where('usage_date', '=', sql<Date>`(now() at time zone 'UTC')::date`)
    .where('translation_provider', '=', translationProvider)
    .executeTakeFirst()
  return Number(row?.chars_sent ?? 0)
}

/** Counted BEFORE a request is sent — a timed-out request may still have been processed (and billed). */
export async function reserveUsage(
  db: Kysely<DB>,
  translationProvider: string,
  chars: number,
): Promise<void> {
  await sql`
    INSERT INTO translation_usage (usage_date, translation_provider, chars_sent, requests)
    VALUES ((now() at time zone 'UTC')::date, ${translationProvider}, ${chars}, 1)
    ON CONFLICT (usage_date, translation_provider)
    DO UPDATE SET chars_sent = translation_usage.chars_sent + excluded.chars_sent,
                  requests = translation_usage.requests + 1
  `.execute(db)
}

// ── Administrative changes (CLI only, never a public API) ─────────────

export async function findCacheRowById(
  db: Kysely<DB>,
  id: number,
): Promise<TranslationCacheRow | null> {
  return (
    (await db
      .selectFrom('translation_cache')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst()) ?? null
  )
}

export async function listCacheRowsByQuality(
  db: Kysely<DB>,
  quality: TranslationQualityStatus,
  limit: number,
): Promise<TranslationCacheRow[]> {
  return db
    .selectFrom('translation_cache')
    .selectAll()
    .where('quality_status', '=', quality)
    .orderBy('updated_at', 'desc')
    .limit(limit)
    .execute()
}

export interface CacheRowChange {
  translated_text?: string
  review_status?: TranslationReviewStatus
  quality_status?: TranslationQualityStatus
  quality_note?: string | null
}

export async function applyCacheRowChange(
  db: Kysely<DB>,
  id: number,
  change: CacheRowChange,
): Promise<void> {
  const now = new Date()
  await db
    .updateTable('translation_cache')
    .set({
      ...change,
      ...(change.review_status !== undefined ? { reviewed_at: now } : {}),
      ...(change.quality_status !== undefined ? { quality_changed_at: now } : {}),
      updated_at: now,
    })
    .where('id', '=', id)
    .execute()
}

/**
 * Another row for the same source text under the given translation
 * provider and policy version — a retranslation of `row` would collide
 * with it on the cache key.
 */
export async function findConflictingCacheRow(
  db: Kysely<DB>,
  row: TranslationCacheRow,
  target: { translationProvider: string; policyVersion: number },
): Promise<number | null> {
  const other = await db
    .selectFrom('translation_cache')
    .select('id')
    .where('translation_provider', '=', target.translationProvider)
    .where('policy_version', '=', target.policyVersion)
    .where('source_language', '=', row.source_language)
    .where('target_language', '=', row.target_language)
    .where('format', '=', row.format)
    .where('source_hash', '=', row.source_hash)
    .where('id', '<>', row.id)
    .executeTakeFirst()
  return other?.id ?? null
}

/**
 * Replaces the machine text of one row with a fresh machine translation
 * (CLI `retranslate`, ADR-0034 §9). The row becomes `machine` again under
 * the current provider and policy; quality status and note are kept.
 * Only applies if text, review status, provider and policy are still what
 * was read, so a concurrent edit (e.g. a `replace`) is never overwritten —
 * compared by value, because `updated_at` has microseconds and a JS Date
 * only milliseconds. Returns whether it applied.
 */
export async function replaceMachineTranslation(
  db: Kysely<DB>,
  row: Pick<
    TranslationCacheRow,
    'id' | 'translated_text' | 'review_status' | 'translation_provider' | 'policy_version'
  >,
  next: { translationProvider: string; policyVersion: number; translatedText: string },
): Promise<boolean> {
  const now = new Date()
  const result = await db
    .updateTable('translation_cache')
    .set({
      translation_provider: next.translationProvider,
      policy_version: next.policyVersion,
      translated_text: next.translatedText,
      machine_translated_text: next.translatedText,
      review_status: 'machine',
      reviewed_at: null,
      generated_at: now,
      updated_at: now,
    })
    .where('id', '=', row.id)
    .where('translated_text', '=', row.translated_text)
    .where('review_status', '=', row.review_status)
    .where('translation_provider', '=', row.translation_provider)
    .where('policy_version', '=', row.policy_version)
    .executeTakeFirst()
  return Number(result.numUpdatedRows) === 1
}

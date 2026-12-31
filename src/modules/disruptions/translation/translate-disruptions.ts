// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely } from 'kysely'
import type { Logger } from 'pino'

import type { DB } from '../../../platform/database/types.js'
import { countChars, planTranslationBudget } from '../../translations/domain/budget-planner.js'
import type { PlanItem, PlanUnit } from '../../translations/domain/budget-planner.js'
import {
  buildProtectedTermPattern,
  protectHtml,
  protectPlainText,
  restoreTranslatedHtml,
  restoreTranslatedPlainText,
  validateTranslatedText,
} from '../../translations/domain/html-protection.js'
import type {
  ProtectedHtml,
  ProtectedPlainText,
  RestoreResult,
  TextValidationResult,
} from '../../translations/domain/html-protection.js'
import { hashNormalizedSource, normalizeSourceText } from '../../translations/domain/source-hash.js'
import type {
  TranslationFailure,
  TranslationFormat,
  TranslationProvider,
} from '../../translations/provider.js'
import {
  cacheKeyOf,
  ensureWatermark,
  findBlockedSourceKeys,
  findCacheRows,
  insertMachineTranslations,
  loadUsageToday,
  recordFailure,
  reserveUsage,
} from '../../translations/translation-cache-repository.js'
import type {
  NewMachineTranslation,
  TranslationWatermark,
} from '../../translations/translation-cache-repository.js'
import { isTitleTranslated } from './translations-read.js'
import { stationInRegion } from '../../monitor/monitor-repository.js'

/**
 * One machine-translation run for disruptions (ADR-0034). Runs as its own
 * job after the imports — never inside an import, its transaction or a
 * request. It only ever writes translation_* tables; the canonical
 * disruption data (content_hash, grouping_key, public_id, versions, source
 * status) is read, never touched, and a provider failure ends the run
 * quietly without affecting anything else.
 *
 * Only post-activation text is ever considered (text-origins.ts); the
 * candidate queries are bounded by the persisted watermark, and inactive
 * content additionally by `historyLookbackDays`, so a run never walks the
 * historical archive.
 */

export interface TranslationPassSettings {
  sourceLanguage: string
  targetLanguage: string
  policyVersion: number
  maxCharsPerRun: number
  maxCharsPerDay: number
  historyLookbackDays: number
}

/**
 * Provider, deren Texte nie maschinell übersetzt werden (ADR-0042): Die
 * ÖBB-Meldungen erscheinen im Wortlaut des unsereoebb.at-Feeds. Die
 * englische Ansicht zeigt das deutsche Original. Gilt unabhängig von OEBB_ENABLED.
 */
export const UNTRANSLATED_PROVIDERS: readonly string[] = ['oebb']

export interface TranslationPassDeps {
  db: Kysely<DB>
  provider: TranslationProvider
  logger: Logger
  settings: TranslationPassSettings
  /** Same allowed-image prefix the importer sanitizes with (MEDIA_URL_PREFIX). */
  mediaUrlPrefix: string | null
  /** Providers never translated (UNTRANSLATED_PROVIDERS) or hidden from the API — not worth any budget. */
  excludedProviders: string[]
  /** Safety cap per candidate class; the lookback already bounds the set. */
  candidateLimit?: number
}

export interface TranslationPassStats {
  watermarkCreated: boolean
  currentCandidates: number
  historyCandidates: number
  itemsCached: number
  itemsBlocked: number
  unitsComplete: number
  unitsPlanned: number
  unitsDeferred: number
  unitsSkippedOversize: number
  unitsSkippedBlocked: number
  requests: number
  charsSent: number
  translationsStored: number
  failuresRecorded: number
  budgetChars: number
  abortedBy: TranslationFailure | null
}

const DEFAULT_CANDIDATE_LIMIT = 10_000

/**
 * `format` (from PlanItem) is the wire format the item is batched and sent
 * in; `storedFormat` is the cache format it is looked up and stored under.
 * They differ only for a plain text with a station name, which goes out in
 * HTML mode (`protectedPlain`) but stays a `text` translation.
 */
interface SourceItem extends PlanItem {
  storedFormat: TranslationFormat
  hash: string
  normalized: string
  protected_: ProtectedHtml | null
  protectedPlain: ProtectedPlainText | null
}

interface CurrentCandidate {
  id: string
  kind: string
  title: string
  description_html: string
}

interface HistoryCandidate {
  id: string
  description: string
}

async function loadCurrentCandidates(
  db: Kysely<DB>,
  watermark: TranslationWatermark,
  deps: TranslationPassDeps,
): Promise<CurrentCandidate[]> {
  const lookbackDays = deps.settings.historyLookbackDays
  const result = await sql<CurrentCandidate>`
    WITH candidate_ids AS (
      SELECT d.id FROM disruptions d WHERE d.status = 'active'
      UNION
      SELECT DISTINCT v.disruption_id FROM disruption_versions v
      WHERE v.id >= ${watermark.firstEligibleVersionId}
        AND v.valid_from >= ${watermark.activatedAt}
        AND v.valid_from >= now() - make_interval(days => ${lookbackDays})
    ),
    origins AS (
      SELECT DISTINCT ON (x.disruption_id) x.disruption_id, x.id AS origin_id, x.valid_from AS origin_valid_from
      FROM (
        SELECT disruption_id, id, version_no, valid_from,
          (lag(title) OVER w IS DISTINCT FROM title
            OR lag(description) OVER w IS DISTINCT FROM description) AS text_changed
        FROM disruption_versions
        WHERE disruption_id IN (SELECT id FROM candidate_ids)
        WINDOW w AS (PARTITION BY disruption_id ORDER BY version_no)
      ) x
      WHERE x.text_changed
      ORDER BY x.disruption_id, x.version_no DESC
    )
    SELECT d.id::text AS id, d.kind, d.title, d.description_html
    FROM origins o
    JOIN disruptions d ON d.id = o.disruption_id
    WHERE o.origin_id >= ${watermark.firstEligibleVersionId}
      AND o.origin_valid_from >= ${watermark.activatedAt}
      AND d.provider_id <> ALL(${deps.excludedProviders}::text[])
      AND (d.status = 'active' OR o.origin_valid_from >= now() - make_interval(days => ${lookbackDays}))
    ORDER BY (d.status = 'active') DESC, o.origin_valid_from DESC, d.id DESC
    LIMIT ${deps.candidateLimit ?? DEFAULT_CANDIDATE_LIMIT}
  `.execute(db)
  return result.rows
}

/**
 * History texts: every version whose description differs from its
 * predecessor (the origin of a history text), plus version 1 once the
 * text has actually changed later — from then on an update entry that
 * repeats the original text differs from the current one. Never because
 * of a pure time/status refresh: an update entry with exactly the current
 * text is served from the current translation at read time instead
 * (disruptions-read-repository.ts). Newest first.
 */
async function loadHistoryCandidates(
  db: Kysely<DB>,
  watermark: TranslationWatermark,
  deps: TranslationPassDeps,
): Promise<HistoryCandidate[]> {
  const result = await sql<HistoryCandidate>`
    SELECT v.id::text AS id, v.description
    FROM disruption_versions v
    JOIN disruptions d ON d.id = v.disruption_id
    WHERE v.id >= ${watermark.firstEligibleVersionId}
      AND v.valid_from >= ${watermark.activatedAt}
      AND v.valid_from >= now() - make_interval(days => ${deps.settings.historyLookbackDays})
      AND d.provider_id <> ALL(${deps.excludedProviders}::text[])
      AND (
        (v.version_no > 1 AND v.description IS DISTINCT FROM (
          SELECT p.description FROM disruption_versions p
          WHERE p.disruption_id = v.disruption_id AND p.version_no = v.version_no - 1
        ))
        OR (v.version_no = 1 AND EXISTS (
          SELECT 1 FROM disruption_versions n
          WHERE n.disruption_id = v.disruption_id AND n.version_no > 1
            AND n.description IS DISTINCT FROM v.description
        ))
      )
    ORDER BY v.valid_from DESC, v.id DESC
    LIMIT ${deps.candidateLimit ?? DEFAULT_CANDIDATE_LIMIT}
  `.execute(db)
  return result.rows
}

/**
 * Station names stay verbatim in translated HTML bodies (policy version 2,
 * ADR-0034 §7): every monitor station's name, plus each part of a name
 * written with "/" ("Rathausplatz/Burgtheater" → also "Rathausplatz",
 * "Burgtheater"), because the feed texts often name just one of them.
 * Since 2026-12-12 titles and history texts are protected too.
 */
async function loadProtectedTermPattern(db: Kysely<DB>): Promise<RegExp | null> {
  const rows = await db
    .selectFrom('monitor_stations')
    .select('name')
    .distinct()
    .where('deleted', '=', false)
    // Disruptions are Viennese; names of all Austrian stations would only
    // bloat the pattern (ADR-0057).
    .where(stationInRegion())
    .execute()
  const terms: string[] = []
  for (const { name } of rows) {
    terms.push(name)
    if (name.includes('/')) {
      terms.push(...name.split('/'))
    }
  }
  return buildProtectedTermPattern(terms)
}

function textItem(text: string, protectedTerms: RegExp | null): SourceItem | null {
  const normalized = normalizeSourceText(text)
  if (normalized === '') {
    return null
  }
  const hash = hashNormalizedSource(normalized)
  const protectedPlain = protectPlainText(normalized, protectedTerms)
  return {
    key: cacheKeyOf('text', hash),
    format: protectedPlain ? 'html' : 'text',
    storedFormat: 'text',
    text: protectedPlain?.html ?? normalized,
    hash,
    normalized,
    protected_: null,
    protectedPlain,
  }
}

function htmlItem(html: string, protectedTerms: RegExp | null): SourceItem | null {
  const normalized = normalizeSourceText(html)
  if (normalized === '') {
    return null
  }
  const hash = hashNormalizedSource(normalized)
  const protected_ = protectHtml(normalized, protectedTerms)
  return {
    key: cacheKeyOf('html', hash),
    format: 'html',
    storedFormat: 'html',
    text: protected_.text,
    hash,
    normalized,
    protected_,
    protectedPlain: null,
  }
}

/** Provider output for one item, checked (and restored) the way its preparation requires. */
function checkOutput(
  item: SourceItem,
  output: string,
  mediaUrlPrefix: string | null,
): RestoreResult | TextValidationResult {
  if (item.protectedPlain) {
    return restoreTranslatedPlainText(item.normalized, item.protectedPlain, output)
  }
  if (item.format === 'html' && item.protected_) {
    return restoreTranslatedHtml(item.normalized, item.protected_, output, mediaUrlPrefix)
  }
  return validateTranslatedText(item.normalized, output)
}

// A broken provider answer (`invalid_response`) is a provider problem, not
// a property of the texts in the batch: recording it per item would block
// correct texts for days after three bad answers (translation_failures).
const RUN_ABORTING: ReadonlySet<TranslationFailure> = new Set([
  'timeout',
  'network',
  'rate_limited',
  'server_error',
  'auth',
  'blocked',
  'invalid_response',
])

export async function runDisruptionTranslationPass(
  deps: TranslationPassDeps,
): Promise<TranslationPassStats> {
  const { db, provider, logger, settings } = deps
  const stats: TranslationPassStats = {
    watermarkCreated: false,
    currentCandidates: 0,
    historyCandidates: 0,
    itemsCached: 0,
    itemsBlocked: 0,
    unitsComplete: 0,
    unitsPlanned: 0,
    unitsDeferred: 0,
    unitsSkippedOversize: 0,
    unitsSkippedBlocked: 0,
    requests: 0,
    charsSent: 0,
    translationsStored: 0,
    failuresRecorded: 0,
    budgetChars: 0,
    abortedBy: null,
  }

  const { watermark, created } = await ensureWatermark(db, settings.targetLanguage)
  stats.watermarkCreated = created
  if (created) {
    logger.info(
      {
        firstEligibleVersionId: watermark.firstEligibleVersionId,
        activatedAt: watermark.activatedAt,
      },
      'translation activated: only text written from now on will be translated',
    )
  }

  // 1. + 2. eligible new content in priority order, as translation units
  const current = await loadCurrentCandidates(db, watermark, deps)
  const history = await loadHistoryCandidates(db, watermark, deps)
  stats.currentCandidates = current.length
  stats.historyCandidates = history.length
  const protectedTerms =
    current.length > 0 || history.length > 0 ? await loadProtectedTermPattern(db) : null

  const units: Array<{ ref: string; items: SourceItem[] }> = [
    ...current.map((row) => ({
      ref: `disruption:${row.id}`,
      items: [
        isTitleTranslated(row.kind) ? textItem(row.title, protectedTerms) : null,
        htmlItem(row.description_html, protectedTerms),
      ].filter((item): item is SourceItem => item !== null),
    })),
    ...history.map((row) => ({
      ref: `version:${row.id}`,
      items: [textItem(row.description, protectedTerms)].filter(
        (item): item is SourceItem => item !== null,
      ),
    })),
  ]

  // 3. – 6. hashes, one cache lookup, one failure lookup, drop hits
  const allItems = new Map(units.flatMap((unit) => unit.items.map((item) => [item.key, item])))
  const cached = await findCacheRows(
    db,
    {
      sourceLanguage: settings.sourceLanguage,
      targetLanguage: settings.targetLanguage,
      keys: [...allItems.values()].map((item) => ({
        format: item.storedFormat,
        sourceHash: item.hash,
        normalizedText: item.normalized,
      })),
    },
    (row) =>
      logger.warn(
        { translationId: row.id },
        'translation cache row does not match its source hash, ignored',
      ),
  )
  const blocked = await findBlockedSourceKeys(db, {
    sourceLanguage: settings.sourceLanguage,
    targetLanguage: settings.targetLanguage,
    hashes: [...allItems.values()].map((item) => item.hash),
  })
  stats.itemsCached = [...allItems.keys()].filter((key) => cached.has(key)).length
  stats.itemsBlocked = [...allItems.keys()].filter(
    (key) => blocked.has(key) && !cached.has(key),
  ).length

  const planUnits: Array<PlanUnit<string>> = []
  for (const unit of units) {
    const missing = unit.items.filter((item) => !cached.has(item.key))
    if (missing.length === 0) {
      stats.unitsComplete++
      continue
    }
    if (missing.some((item) => blocked.has(item.key))) {
      stats.unitsSkippedBlocked++
      continue
    }
    planUnits.push({ unit: unit.ref, items: missing })
  }

  // 7. hard character budget — per run and per UTC day, computed up front
  const usedToday = await loadUsageToday(db, provider.providerId)
  const budgetChars = Math.max(
    0,
    Math.min(settings.maxCharsPerRun, settings.maxCharsPerDay - usedToday),
  )
  stats.budgetChars = budgetChars
  const plan = planTranslationBudget(planUnits, {
    budgetChars,
    maxItemChars: settings.maxCharsPerRun,
    maxInputsPerRequest: provider.limits.maxInputsPerRequest,
    maxCharsPerRequest: provider.limits.maxCharsPerRequest,
  })
  stats.unitsPlanned = plan.plannedUnits.length
  stats.unitsDeferred = plan.deferredUnits
  stats.unitsSkippedOversize = plan.skippedOversize.length
  if (plan.skippedOversize.length > 0) {
    logger.warn({ units: plan.skippedOversize }, 'translation units too large for any run, skipped')
  }

  // 8. – 11. send, validate, persist
  const send = async (items: SourceItem[]): Promise<boolean> => {
    const chars = items.reduce((sum, item) => sum + countChars(item.text), 0)
    if (stats.charsSent + chars > budgetChars) {
      return false
    }
    await reserveUsage(db, provider.providerId, chars)
    stats.requests++
    stats.charsSent += chars
    const format = items[0]!.format
    const result = await provider.translate({
      sourceLanguage: settings.sourceLanguage,
      targetLanguage: settings.targetLanguage,
      format,
      inputs: items.map((item) => item.text),
    })

    if (!result.ok) {
      if (RUN_ABORTING.has(result.failure)) {
        stats.abortedBy = result.failure
        logger.warn(
          { failure: result.failure, status: result.status, inputs: items.length },
          'translation provider unavailable, ending this run',
        )
        return false
      }
      if (result.failure === 'bad_request' && items.length > 1) {
        // Isolate the offending input(s): each once more on its own —
        // bounded by the batch size and still counted against the budget.
        for (const item of items) {
          if (!(await send([item]))) {
            return false
          }
        }
        return true
      }
      for (const item of items) {
        await fail(item, result.failure)
      }
      return true
    }

    const translations: NewMachineTranslation[] = []
    for (const [index, item] of items.entries()) {
      const output = result.outputs[index] ?? ''
      const checked = checkOutput(item, output, deps.mediaUrlPrefix)
      if (!checked.ok) {
        await fail(item, checked.reason)
        continue
      }
      translations.push({
        translationProvider: provider.providerId,
        policyVersion: settings.policyVersion,
        sourceLanguage: settings.sourceLanguage,
        targetLanguage: settings.targetLanguage,
        format: item.storedFormat,
        sourceHash: item.hash,
        sourceText: item.normalized,
        translatedText: 'html' in checked ? checked.html : checked.text,
        sourceCharCount: countChars(item.normalized),
      })
    }
    stats.translationsStored += await insertMachineTranslations(db, translations)
    return true
  }

  const fail = async (item: SourceItem, reason: string): Promise<void> => {
    stats.failuresRecorded++
    logger.warn({ format: item.storedFormat, reason }, 'translation rejected for one input')
    await recordFailure(db, {
      sourceLanguage: settings.sourceLanguage,
      targetLanguage: settings.targetLanguage,
      format: item.storedFormat,
      sourceHash: item.hash,
      reason,
    })
  }

  for (const batch of plan.batches) {
    if (!(await send(batch.items as SourceItem[]))) {
      break
    }
  }

  logger.info({ ...stats }, 'translation run finished')
  return stats
}

export interface SingleTranslationDeps {
  db: Kysely<DB>
  provider: TranslationProvider
  settings: Pick<TranslationPassSettings, 'sourceLanguage' | 'targetLanguage' | 'maxCharsPerDay'>
  mediaUrlPrefix: string | null
}

export type SingleTranslationResult =
  { ok: true; translatedText: string; charsSent: number } | { ok: false; reason: string }

/**
 * Translates one already stored source text again (CLI `retranslate`,
 * ADR-0034 §9), with exactly the preparation and checks of a regular run:
 * station names protected (policy 2; in titles and history texts too),
 * placeholders restored,
 * sanitized, and the result rejected on any deviation. Counted against the
 * daily budget before sending. Stores nothing and records no failure —
 * the caller decides what to write.
 */
export async function translateSingleSource(
  deps: SingleTranslationDeps,
  source: { format: 'text' | 'html'; text: string },
): Promise<SingleTranslationResult> {
  const { db, provider, settings } = deps
  const protectedTerms = await loadProtectedTermPattern(db)
  const item =
    source.format === 'html'
      ? htmlItem(source.text, protectedTerms)
      : textItem(source.text, protectedTerms)
  if (!item) {
    return { ok: false, reason: 'empty source text' }
  }
  const chars = countChars(item.text)
  if (chars > provider.limits.maxCharsPerRequest) {
    return { ok: false, reason: `text too long for one request (${chars} characters)` }
  }
  const usedToday = await loadUsageToday(db, provider.providerId)
  if (usedToday + chars > settings.maxCharsPerDay) {
    return { ok: false, reason: 'daily character budget (TRANSLATION_MAX_CHARS_PER_DAY) exhausted' }
  }

  await reserveUsage(db, provider.providerId, chars)
  const result = await provider.translate({
    sourceLanguage: settings.sourceLanguage,
    targetLanguage: settings.targetLanguage,
    format: item.format,
    inputs: [item.text],
  })
  if (!result.ok) {
    return { ok: false, reason: `translator failed: ${result.failure}` }
  }
  const output = result.outputs[0] ?? ''
  const checked = checkOutput(item, output, deps.mediaUrlPrefix)
  if (!checked.ok) {
    return { ok: false, reason: `translation rejected: ${checked.reason}` }
  }
  return {
    ok: true,
    translatedText: 'html' in checked ? checked.html : checked.text,
    charsSent: chars,
  }
}

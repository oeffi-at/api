// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { TranslationReviewStatus } from '../../platform/database/types.js'
import { sanitizeHumanTranslationHtml, validateTranslatedText } from './domain/html-protection.js'
import type { CacheRowChange, TranslationCacheRow } from './translation-cache-repository.js'

/**
 * Administrative changes to a stored translation (ADR-0034), decided
 * without touching the database — the CLI shows the result as a dry run
 * and only applies it with --force. Pure, see translation-admin.test.ts.
 *
 * Review and quality are separate axes: `human_edited` can only come from
 * an actual replacement text, and `machine` is never promoted by anything
 * but a person's action here.
 */

export type AdminAction =
  | { kind: 'flag'; note: string | null }
  | { kind: 'suppress'; note: string | null }
  | { kind: 'activate' }
  | { kind: 'set-review'; status: Exclude<TranslationReviewStatus, 'human_edited'> }
  | { kind: 'replace'; text: string }
  | { kind: 'revert' }

export type AdminPlan = { ok: true; change: CacheRowChange } | { ok: false; reason: string }

export function planAdminChange(
  row: TranslationCacheRow,
  action: AdminAction,
  mediaUrlPrefix: string | null,
): AdminPlan {
  switch (action.kind) {
    case 'flag':
      return { ok: true, change: { quality_status: 'flagged', quality_note: action.note } }
    case 'suppress':
      return { ok: true, change: { quality_status: 'suppressed', quality_note: action.note } }
    case 'activate':
      return { ok: true, change: { quality_status: 'active', quality_note: null } }
    case 'set-review':
      if (row.review_status === 'human_edited') {
        return {
          ok: false,
          reason: 'text was edited by a person — use `revert` to go back to the machine text',
        }
      }
      return { ok: true, change: { review_status: action.status } }
    case 'replace': {
      if (row.format === 'html') {
        const checked = sanitizeHumanTranslationHtml(row.source_text, action.text, mediaUrlPrefix)
        if (!checked.ok) {
          return { ok: false, reason: checked.reason }
        }
        return {
          ok: true,
          change: { translated_text: checked.html, review_status: 'human_edited' },
        }
      }
      const checked = validateTranslatedText(row.source_text, action.text)
      if (!checked.ok) {
        return { ok: false, reason: checked.reason }
      }
      return { ok: true, change: { translated_text: checked.text, review_status: 'human_edited' } }
    }
    case 'revert':
      return {
        ok: true,
        change: { translated_text: row.machine_translated_text, review_status: 'machine' },
      }
  }
}

/**
 * Whether a stored row may be machine-translated again (`retranslate`).
 * A person's text is never thrown away by a machine run: `human_edited`
 * has to be reverted first. A row that would collide on the cache key with
 * another row of the current provider and policy is left alone — that
 * other row is the one to retranslate.
 */
export function checkRetranslatable(
  row: TranslationCacheRow,
  conflictingRowId: number | null,
): { ok: true } | { ok: false; reason: string } {
  if (row.review_status === 'human_edited') {
    return {
      ok: false,
      reason:
        'text was edited by a person — `revert` it first, or correct it directly with `replace`',
    }
  }
  if (conflictingRowId !== null) {
    return {
      ok: false,
      reason: `translation ${conflictingRowId} already holds this text under the current provider and policy — retranslate that one`,
    }
  }
  return { ok: true }
}

/**
 * A fresh machine result that changes nothing worth writing: the same text
 * on a row that is either already current machine output, or was approved
 * by a person — rewriting the latter would only drop its review status.
 */
export function isRetranslationUnchanged(
  row: TranslationCacheRow,
  translatedText: string,
  target: { translationProvider: string; policyVersion: number },
): boolean {
  if (translatedText !== row.translated_text) {
    return false
  }
  if (row.review_status !== 'machine') {
    return true
  }
  return (
    row.translation_provider === target.translationProvider &&
    row.policy_version === target.policyVersion
  )
}

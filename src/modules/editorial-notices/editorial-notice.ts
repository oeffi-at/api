// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import sanitizeHtml from 'sanitize-html'

import { toPlainText } from '../../platform/security/html-sanitizer.js'

export const EDITORIAL_NOTICE_MAX_LENGTH = 1000

export interface NormalizedEditorialNoticeContent {
  title: string | null
  text: string
  textHtml: string
}

export function normalizeEditorialNoticeTitle(rawTitle: string | null): string | null {
  const title = rawTitle === null ? null : toPlainText(rawTitle)
  if (title !== null && (title.length === 0 || title.length > 120)) {
    throw new Error('notice title must contain 1 to 120 plain-text characters')
  }
  return title
}

export function normalizeEditorialNoticeText(rawText: string): { text: string; textHtml: string } {
  const textHtml = sanitizeHtml(rawText, {
    allowedTags: ['b', 'strong', 'i', 'em', 'u', 's', 'br'],
    allowedAttributes: {},
    disallowedTagsMode: 'discard',
  }).trim()
  const text = toPlainText(textHtml)
  if (text.length === 0 || text.length > EDITORIAL_NOTICE_MAX_LENGTH) {
    throw new Error(`notice text must contain 1 to ${EDITORIAL_NOTICE_MAX_LENGTH} characters`)
  }
  return { text, textHtml }
}

export function normalizeEditorialNoticeContent(
  rawTitle: string | null,
  rawText: string,
): NormalizedEditorialNoticeContent {
  return {
    title: normalizeEditorialNoticeTitle(rawTitle),
    ...normalizeEditorialNoticeText(rawText),
  }
}

export function assertEditorialNoticeValidityWindow(
  validFrom: Date | null,
  validUntil: Date | null,
): void {
  if (validFrom !== null && validUntil !== null && validUntil <= validFrom) {
    throw new Error('valid_until must be later than valid_from')
  }
}

export type EditorialNoticeStatus = 'active' | 'scheduled' | 'expired' | 'disabled'

/**
 * What a notice currently is from a reader's point of view — the same
 * window rule as listActiveEditorialNotices (inclusive `valid_from`,
 * exclusive `valid_until`).
 */
export function editorialNoticeStatus(
  notice: { enabled: boolean; validFrom: Date | null; validUntil: Date | null },
  now: Date,
): EditorialNoticeStatus {
  if (!notice.enabled) return 'disabled'
  if (notice.validUntil !== null && notice.validUntil <= now) return 'expired'
  if (notice.validFrom !== null && notice.validFrom > now) return 'scheduled'
  return 'active'
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { styleText } from 'node:util'

import { editorialNoticeStatus } from '../../../../modules/editorial-notices/editorial-notice.js'
import type { EditorialNoticeStatus } from '../../../../modules/editorial-notices/editorial-notice.js'
import type { EditorialNotice } from '../../../../modules/editorial-notices/editorial-notices-repository.js'
import type { EditorialNoticeScope } from '../../types.js'
import { formatVienna } from '../../../time/vienna-date-input.js'

/**
 * Pure text formatting for oeffi-cli — kept apart from the prompts so it
 * can be unit-tested. Everything user-facing is German, times are Vienna.
 */

export const STATUS_LABELS: Record<EditorialNoticeStatus, string> = {
  active: 'aktiv',
  scheduled: 'geplant',
  expired: 'abgelaufen',
  disabled: 'deaktiviert',
}

const STATUS_COLORS: Record<EditorialNoticeStatus, Parameters<typeof styleText>[0]> = {
  active: 'green',
  scheduled: 'cyan',
  expired: 'gray',
  disabled: 'yellow',
}

export const SCOPE_LABELS: Record<EditorialNoticeScope, string> = {
  global: 'Überall (global)',
  line: 'Linie',
  station: 'Station',
  disruption: 'Störung',
}

export function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

export function scopeLabel(scopeType: EditorialNoticeScope, scopeId: string | null): string {
  return scopeType === 'global' ? SCOPE_LABELS.global : `${SCOPE_LABELS[scopeType]} ${scopeId}`
}

export function validityLabel(validFrom: Date | null, validUntil: Date | null): string {
  const from = validFrom ? formatVienna(validFrom) : 'sofort'
  const until = validUntil ? formatVienna(validUntil) : 'bis auf Weiteres'
  return `${from} → ${until}`
}

export function statusBadge(status: EditorialNoticeStatus): string {
  return styleText(STATUS_COLORS[status], `[${STATUS_LABELS[status]}]`)
}

/** One line in the notice picker. */
export function noticeChoiceName(notice: EditorialNotice, now: Date): string {
  const status = editorialNoticeStatus(notice, now)
  const headline = truncate(notice.title ?? notice.text, 50)
  return `#${notice.id} ${statusBadge(status)} ${scopeLabel(notice.scopeType, notice.scopeId)} – ${headline}`
}

export interface NoticeDraft {
  scopeType: EditorialNoticeScope
  scopeId: string | null
  title: string | null
  text: string
  textHtml: string
  validFrom: Date | null
  validUntil: Date | null
}

/** Multi-line summary shown before every write and in the detail view. */
export function noticeSummary(notice: NoticeDraft & { enabled?: boolean }, now: Date): string {
  const lines = [
    `  Bereich:    ${scopeLabel(notice.scopeType, notice.scopeId)}`,
    `  Titel:      ${notice.title ?? '(kein Titel)'}`,
    `  Text:       ${notice.text}`,
  ]
  if (notice.textHtml !== notice.text) {
    lines.push(`  Formatiert: ${notice.textHtml}`)
  }
  lines.push(`  Gültig:     ${validityLabel(notice.validFrom, notice.validUntil)} (Wiener Zeit)`)
  if (notice.enabled !== undefined) {
    const status = editorialNoticeStatus(
      { enabled: notice.enabled, validFrom: notice.validFrom, validUntil: notice.validUntil },
      now,
    )
    lines.push(`  Status:     ${statusBadge(status)}`)
  }
  return lines.join('\n')
}

type Comparable = string | null

/** `Feld: alt → neu` lines for every field that differs. */
export function noticeDiff(before: NoticeDraft, after: NoticeDraft): string[] {
  const fields: Array<[string, Comparable, Comparable]> = [
    ['Titel', before.title, after.title],
    ['Text', before.textHtml, after.textHtml],
    [
      'Gültig ab',
      before.validFrom ? formatVienna(before.validFrom) : 'sofort',
      after.validFrom ? formatVienna(after.validFrom) : 'sofort',
    ],
    [
      'Gültig bis',
      before.validUntil ? formatVienna(before.validUntil) : 'bis auf Weiteres',
      after.validUntil ? formatVienna(after.validUntil) : 'bis auf Weiteres',
    ],
  ]
  return fields
    .filter(([, from, to]) => from !== to)
    .map(([label, from, to]) => `  ${label}: ${from ?? '(leer)'} → ${to ?? '(leer)'}`)
}

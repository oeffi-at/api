// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from '@hono/zod-openapi'

import { LIFECYCLE_STATUSES } from '../../../modules/disruptions/lifecycle-sql.js'
import type { LifecycleStatus } from '../../../modules/disruptions/lifecycle-sql.js'
import { NOTICE_TYPES } from '../../../modules/disruptions/domain/disruption-stats.js'
import type { NoticeType } from '../../../modules/disruptions/domain/disruption-stats.js'

/**
 * Query parameters shared by several /v1 routes (Phase 4, S2): line ids,
 * lifecycle, ISO dates and display types. Each one validates strictly and
 * rejects the whole request on any bad element (documented 400), and
 * normalises to a stable value so cache keys do not depend on order.
 */

/** Guards against a pathological filter expanding into an unbounded `IN` list. */
const MAX_LINE_IDS = 100

/**
 * `Date` rolls an impossible day forward (`2026-02-31` becomes 3 March)
 * instead of rejecting it, so the calendar date is checked separately.
 */
function isRealCalendarDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() + 1 === month && date.getUTCDate() === day
  )
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[Tt]\d{2}:\d{2}(:\d{2}(\.\d+)?)?([Zz]|[+-]\d{2}:\d{2})$/

/**
 * Accepts a plain date or a full RFC 3339 timestamp, and nothing else.
 * `new Date()` alone would swallow `2026` or `12,34` as "valid", which is
 * how a mistyped filter used to become a silently different query.
 */
function parseQueryDate(value: string): Date | null {
  const match = DATE_ONLY.exec(value) ?? DATE_TIME.exec(value)
  if (!match) {
    return null
  }
  if (!isRealCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]))) {
    return null
  }
  const parsed = new Date(DATE_ONLY.test(value) ? `${value}T00:00:00Z` : value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

// A plain comma-separated list, not the legacy `line_ids[]` bracket
// syntax — a deliberate v1 simplification (the v1 contract
// explicitly does not require reproducing legacy query syntax).
//
// Every element is validated. Dropping the unparseable ones instead (the
// original behaviour) meant `line_ids=12,abc` silently became "line 12"
// and `line_ids=abc` silently became "no line filter at all" — the latter
// answering with potentially every disruption, which is the opposite of
// what the caller asked for and contradicts the documented 400.
export const lineIdsQuerySchema = z
  .string()
  .optional()
  .transform((value, ctx) => {
    if (value === undefined || value.trim().length === 0) {
      return undefined
    }
    const parts = value.split(',').map((part) => part.trim())
    if (parts.length > MAX_LINE_IDS) {
      ctx.addIssue({
        code: 'custom',
        message: `\`line_ids\` accepts at most ${MAX_LINE_IDS} ids`,
      })
      return z.NEVER
    }
    const ids: number[] = []
    for (const part of parts) {
      if (!/^\d+$/.test(part) || Number(part) <= 0 || !Number.isSafeInteger(Number(part))) {
        ctx.addIssue({
          code: 'custom',
          message: `\`line_ids\` must be a comma-separated list of positive integers; got \`${part}\``,
        })
        return z.NEVER
      }
      ids.push(Number(part))
    }
    return ids
  })
  .openapi({
    example: '12,34',
    description: 'Comma-separated positive line ids. Any invalid element rejects the request.',
  })

// `current` is the original ADR-0035 value (= active + planned) and stays
// valid; the three display states can be combined freely (OR). Normalised to
// a sorted, de-duplicated list so the cache key does not depend on order, and
// to `undefined` when every state is selected — that is no filter at all.
export const lifecycleQuerySchema = z
  .string()
  .optional()
  .transform((value, ctx) => {
    if (value === undefined || value.trim().length === 0) {
      return undefined
    }
    const selected = new Set<LifecycleStatus>()
    for (const part of value.split(',').map((p) => p.trim())) {
      if (part === 'current') {
        selected.add('active')
        selected.add('planned')
      } else if ((LIFECYCLE_STATUSES as readonly string[]).includes(part)) {
        selected.add(part as LifecycleStatus)
      } else {
        ctx.addIssue({
          code: 'custom',
          message: `\`lifecycle\` must be a comma-separated list of active, planned, ended or current; got \`${part}\``,
        })
        return z.NEVER
      }
    }
    if (selected.size === LIFECYCLE_STATUSES.length) {
      return undefined
    }
    return LIFECYCLE_STATUSES.filter((status) => selected.has(status))
  })
  .openapi({
    example: 'active,planned',
    description:
      'Lifecycle filter (ADR-0035), applied before pagination: a comma-separated list of display states, combined with OR. `ended`: `status` is `deleted`, OR (not an elevator, `start_time` not in the future, and `effective_end_time` has passed without a later `last_seen_at`), OR an acute disruption (`kind` `disruption`, neither `is_stop_change` nor `is_news`, already started) whose `last_seen_at` is older than 7 days. `planned`: not `deleted`, not an elevator, and `start_time` in the future. `active`: everything else. `current` = `active,planned`. All three together is the same as no filter. Combine with `status=all` to include deleted rows. Independent of `to` (`start_time` before `to`), which excludes planned disruptions starting later — omit `to` when asking for `planned`. Judged against the request time; a cached response can lag a time-based transition by at most the disruptions cache TTL.',
  })

export function isoDateTimeQuerySchema(paramName: string) {
  return z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value.trim().length === 0) {
        return undefined
      }
      const parsed = parseQueryDate(value.trim())
      if (parsed === null) {
        ctx.addIssue({
          code: 'custom',
          message: `\`${paramName}\` must be an ISO 8601 date (2026-08-01) or date-time (2026-08-01T00:00:00Z)`,
        })
        return z.NEVER
      }
      return parsed
    })
    .openapi({
      example: '2026-08-01T00:00:00Z',
      description: 'ISO 8601 date (2026-08-01) or date-time with offset (2026-08-01T00:00:00Z).',
    })
}

// Normalised to a sorted, de-duplicated list so the cache key does not
// depend on order, and to `undefined` when every type is selected — that is
// no filter at all (same convention as `lifecycle` on GET /v1/disruptions).
export const noticeTypeQuerySchema = z
  .string()
  .optional()
  .transform((value, ctx) => {
    if (value === undefined || value.trim().length === 0) {
      return undefined
    }
    const selected = new Set<NoticeType>()
    for (const part of value.split(',').map((p) => p.trim())) {
      if (!(NOTICE_TYPES as readonly string[]).includes(part)) {
        ctx.addIssue({
          code: 'custom',
          message: `\`type\` must be a comma-separated list of ${NOTICE_TYPES.join(', ')}; got \`${part}\``,
        })
        return z.NEVER
      }
      selected.add(part as NoticeType)
    }
    if (selected.size === NOTICE_TYPES.length) {
      return undefined
    }
    return NOTICE_TYPES.filter((type) => selected.has(type))
  })
  .openapi({
    example: 'acute,construction',
    description:
      'Display types, comma-separated, combined with OR. Derived per disruption in this priority: `stop_change` (`is_stop_change`), `construction` (`kind`), `elevator` (`kind`), `planned` (`is_news`, or `start_time` after the request time), otherwise `acute`. Same derivation as the frontend filter pills.',
  })

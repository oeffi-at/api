// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Pure building blocks of the disruption statistics (ADR-0043,
 * GET /v1/disruptions/stats) — kept free of SQL so they are unit-testable.
 */

/**
 * The five display types the frontend's filter pills use
 * (oeffi/src/lib/noticeTypes.ts): the canonical `kind` (ADR-0003) refined by
 * `is_stop_change` (ADR-0014) and the time-relative `planned` (ADR-0016).
 * Order = response order of `by_type`.
 */
export const NOTICE_TYPES = ['acute', 'construction', 'elevator', 'stop_change', 'planned'] as const
export type NoticeType = (typeof NOTICE_TYPES)[number]

export const STATS_INTERVALS = ['day', 'week', 'month'] as const
export type StatsInterval = (typeof STATS_INTERVALS)[number]

/** Every bucket boundary is a local midnight in this zone. */
export const STATS_TIMEZONE = 'Europe/Vienna' as const

const DAY_MS = 24 * 60 * 60 * 1000

/** Window used when the caller gives no `from`. */
export const DEFAULT_STATS_RANGE_DAYS = 90
/** Upper bound for `to - from` — keeps the timeline and the scan bounded. */
export const MAX_STATS_RANGE_DAYS = 3 * 366
export const DEFAULT_TOP_LINES = 10
export const MAX_TOP_LINES = 50

/** Up to this span, `auto` picks daily buckets (≈ two months, ≤ 63 points). */
const AUTO_DAY_MAX_DAYS = 62
/** Up to this span, `auto` picks weekly buckets (≤ 54 points); beyond: monthly. */
const AUTO_WEEK_MAX_DAYS = 366

export function resolveStatsInterval(
  requested: StatsInterval | 'auto',
  from: Date,
  to: Date,
): StatsInterval {
  if (requested !== 'auto') {
    return requested
  }
  const days = (to.getTime() - from.getTime()) / DAY_MS
  if (days <= AUTO_DAY_MAX_DAYS) return 'day'
  if (days <= AUTO_WEEK_MAX_DAYS) return 'week'
  return 'month'
}

/**
 * The effective `[from, to)` window. Defaults: `to` = now rounded down to the
 * minute (so repeated default requests share one cache entry), `from` =
 * DEFAULT_STATS_RANGE_DAYS before `to`.
 */
export function resolveStatsRange(
  from: Date | undefined,
  to: Date | undefined,
  now: Date,
): { from: Date; to: Date } {
  const effectiveTo = to ?? new Date(Math.floor(now.getTime() / 60_000) * 60_000)
  const effectiveFrom = from ?? new Date(effectiveTo.getTime() - DEFAULT_STATS_RANGE_DAYS * DAY_MS)
  return { from: effectiveFrom, to: effectiveTo }
}

/** `null` = valid; otherwise the reason the window is rejected. */
export function validateStatsRange(from: Date, to: Date): string | null {
  if (from.getTime() >= to.getTime()) {
    return '`from` must be before `to`'
  }
  if (to.getTime() - from.getTime() > MAX_STATS_RANGE_DAYS * DAY_MS) {
    return `the range between \`from\` and \`to\` may span at most ${MAX_STATS_RANGE_DAYS} days`
  }
  return null
}

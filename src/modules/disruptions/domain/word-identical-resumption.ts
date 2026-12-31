// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Word-identical follow-up messages (Nachtrag 2026-11 zu ADR-0024/ADR-0037).
 *
 * Wiener Linien re-issue many construction stop notices every day with the
 * exact same text: the slot (`R<rbl>-<LineID>`) carries the notice until its
 * announced end (typically 23:59), disappears from the feed, and reappears
 * the next morning (typically 04:45) with a new validity window. Rules 1/2 of
 * external-id-continuity.ts treat every such reappearance as a new event, so
 * one long-running construction site turned into one Disruption — and one
 * slug — per day (26E Donaufelder Straße: 11 versions since 14.09.).
 *
 * This is the narrow exception: the reappearance *resumes* the concluded
 * Disruption instead of starting a new one, when all of the following hold:
 *
 *  - not an elevator notice (their times are repair slots, not the event's
 *    end — member-lifecycle.ts) and not a news item;
 *  - the member's own content is word-identical: title, description and line
 *    set (hasMemberContentChanged), with known previous content;
 *  - same grouping key (provider, kind, category and the normalized text —
 *    grouping.ts), so a category or kind change never resumes;
 *  - the previous occurrence ended *regularly*: it had a known effective end
 *    (resume ?? end) and left the feed no earlier than that end minus a small
 *    tolerance — a notice withdrawn early is a genuine end;
 *  - the reappearance is observed no later than the first 08:00 Vienna time
 *    after that effective end. Day lines are back between ~04:30 and ~05:00,
 *    observed gaps go up to ~5 h; a fixed hour threshold would cut an
 *    early-evening end too short and a late one too long.
 *
 * Night lines (N…) are deliberately not special-cased yet: their notices end
 * in the morning and would only be resumed if re-issued before 08:00. The
 * maintenance dry-run (merge-word-identical-follow-ups) reports them.
 *
 * Pure function — no clock, no DB — see word-identical-resumption.test.ts.
 */

import {
  viennaWallClockToDate,
  VIENNA_TIME_ZONE,
} from '../../../platform/time/vienna-date-input.js'

/** Leaving the feed up to this much before the announced end still counts as regular. */
export const REGULAR_END_TOLERANCE_MS = 15 * 60_000

/** Vienna wall-clock hour by which a re-issued notice must be back. */
export const RESUMPTION_DEADLINE_HOUR = 8

export interface ResumptionInput {
  kind: string
  isNews: boolean
  /** The member's own grouping key before this tick (`null` = unknown) and the incoming one. */
  previousGroupingKey: string | null
  incomingGroupingKey: string
  /** Whether the member's own last known content is known at all. */
  previousContentKnown: boolean
  /** hasMemberContentChanged(previous, incoming). */
  contentChanged: boolean
  /** The member's own persisted times (disruption_member_state). */
  endTime: Date | null
  resumeTime: Date | null
  /**
   * When the previous occurrence left the feed: the member's own
   * missing_since_at, else the Disruption's deleted_at. `null` = unknown.
   */
  endedAt: Date | null
  observedAt: Date
}

const viennaDateFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: VIENNA_TIME_ZONE,
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  hourCycle: 'h23',
})

/** The first instant strictly after `after` at which Vienna's clocks show `hour`:00. */
export function nextViennaHour(after: Date, hour: number): Date {
  const parts = Object.fromEntries(
    viennaDateFormatter.formatToParts(after).map((p) => [p.type, p.value]),
  )
  const sameDay = viennaWallClockToDate({
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour,
    minute: 0,
  })
  if (sameDay.getTime() > after.getTime()) {
    return sameDay
  }
  // Next calendar day — Date.UTC normalizes month/year overflow.
  const next = new Date(
    Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + 1),
  )
  return viennaWallClockToDate({
    year: next.getUTCFullYear(),
    month: next.getUTCMonth() + 1,
    day: next.getUTCDate(),
    hour,
    minute: 0,
  })
}

export function isWordIdenticalResumption(input: ResumptionInput): boolean {
  if (input.kind === 'elevator' || input.isNews) return false
  if (!input.previousContentKnown || input.contentChanged) return false
  if (
    input.previousGroupingKey === null ||
    input.previousGroupingKey !== input.incomingGroupingKey
  ) {
    return false
  }
  const effectiveEnd = input.resumeTime ?? input.endTime
  if (effectiveEnd === null || input.endedAt === null) return false
  if (input.endedAt.getTime() < effectiveEnd.getTime() - REGULAR_END_TOLERANCE_MS) return false
  const deadline = nextViennaHour(effectiveEnd, RESUMPTION_DEADLINE_HOUR)
  return input.observedAt.getTime() <= deadline.getTime()
}

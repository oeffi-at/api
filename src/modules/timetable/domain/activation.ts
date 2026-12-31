// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Whether a freshly read feed may replace the active version (ADR-0055).
 * Pure; the import job only executes the decision.
 */

export interface FeedSummary {
  validFrom: string | null
  validTo: string | null
  tripCount: number
}

export type ActivationDecision =
  | { action: 'activate' }
  | { action: 'skip'; reason: 'empty' | 'future' | 'expired' | 'too_few_trips' }

function covers(feed: FeedSummary, date: string): boolean {
  return (
    feed.validFrom !== null &&
    feed.validTo !== null &&
    feed.validFrom <= date &&
    date <= feed.validTo
  )
}

export function decideActivation(params: {
  today: string
  active: FeedSummary | null
  candidate: FeedSummary
  minTripRatio: number
}): ActivationDecision {
  const { today, active, candidate } = params
  if (candidate.tripCount === 0 || candidate.validFrom === null || candidate.validTo === null) {
    return { action: 'skip', reason: 'empty' }
  }
  const activeCoversToday = active !== null && covers(active, today)
  if (!activeCoversToday) {
    // Nothing usable today: anything non-empty is at least as good, but a
    // version that is older than the active one is not.
    if (active?.validTo && candidate.validTo < active.validTo) {
      return { action: 'skip', reason: 'expired' }
    }
    return { action: 'activate' }
  }
  if (candidate.validFrom > today) {
    // Next timetable year, published early: keep today's timetable until the change.
    return { action: 'skip', reason: 'future' }
  }
  if (candidate.validTo < today) {
    return { action: 'skip', reason: 'expired' }
  }
  if (candidate.tripCount < active.tripCount * params.minTripRatio) {
    return { action: 'skip', reason: 'too_few_trips' }
  }
  return { action: 'activate' }
}

export type ExpiryState =
  | { state: 'none' }
  | { state: 'ok'; validTo: string }
  | { state: 'ending'; validTo: string }
  | { state: 'expired'; validTo: string }
  | { state: 'not_started'; validFrom: string }

export function expiryState(
  feed: { validFrom: string | null; validTo: string | null } | null,
  today: string,
  warningDate: string,
): ExpiryState {
  if (!feed?.validFrom || !feed.validTo) return { state: 'none' }
  if (today < feed.validFrom) return { state: 'not_started', validFrom: feed.validFrom }
  if (feed.validTo < today) return { state: 'expired', validTo: feed.validTo }
  if (feed.validTo < warningDate) return { state: 'ending', validTo: feed.validTo }
  return { state: 'ok', validTo: feed.validTo }
}

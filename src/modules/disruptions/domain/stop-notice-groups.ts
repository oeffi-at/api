// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Stop notices and the events they belong to (ADR-0044).
 *
 * Wiener Linien's source category 3 ("Störung Kurz") carries the texts of
 * the displays at individual stops. One incident arrives as one notice per
 * platform, and the line on a notice is the line of that platform, not
 * necessarily the affected one ("line 25: replacement bus 26E stops …").
 * The source does not link these notices. This module derives the event a
 * notice belongs to and reads the lines a text names — display information
 * only: nothing is merged, every notice keeps its own id, text and history.
 */

import { relate } from './related-disruptions.js'
import type { RelationSubject } from './related-disruptions.js'

/** Wiener Linien `trafficInfoCategories` id of "stoerungkurz". */
export const WL_SHORT_NOTICE_CATEGORY_ID = 3

export function isStopNotice(row: {
  providerId: string
  categoryId: number
  isNews: boolean
}): boolean {
  return (
    row.providerId === 'wiener-linien' &&
    row.categoryId === WL_SHORT_NOTICE_CATEGORY_ID &&
    !row.isNews
  )
}

/**
 * How far apart two stop notices without a message may start and still be
 * one event (Nachtrag 2026-12-02 zu ADR-0044). Line 27, 2026-12-02:
 * "Fahrtbehinderung / wegen Stromstörung" at 14:58:59 and "Stromstörung /
 * Betrieb ab Nordbrücke" at 14:59:30, no line-wide message.
 */
export const STOP_NOTICE_PARTNER_WINDOW_MS = 10 * 60_000

const startOf = (s: RelationSubject) => (s.startTime ?? s.firstSeenAt).getTime()

/** The closest related message that is not itself a stop notice. */
function closestMessage(
  subject: RelationSubject,
  candidates: readonly RelationSubject[],
): RelationSubject | null {
  let best: RelationSubject | null = null
  let bestGap = Number.POSITIVE_INFINITY
  for (const candidate of candidates) {
    if (candidate.isStopNotice || relate(subject, candidate) === null) continue
    const gap = Math.abs(startOf(candidate) - startOf(subject))
    if (gap < bestGap || (gap === bestGap && best !== null && candidate.publicId < best.publicId)) {
      best = candidate
      bestGap = gap
    }
  }
  return best
}

/** Whether `a` starts before `b`; equal starts go to the smaller public id. */
function startsBefore(a: RelationSubject, b: RelationSubject): boolean {
  return startOf(a) < startOf(b) || (startOf(a) === startOf(b) && a.publicId < b.publicId)
}

/**
 * The event a stop notice belongs to: the related disruption (ADR-0040) that
 * is not itself a stop notice and started closest to the notice — the acute
 * disruption or the construction work the display text is about. Ties go to
 * the smaller public id.
 *
 * Without such a message (Nachtrag 2026-12-02 zu ADR-0044): the earliest
 * related, still active stop notice that started at most
 * STOP_NOTICE_PARTNER_WINDOW_MS before this one and has no message of its
 * own either. Wiener Linien sometimes report an incident only on the
 * displays, with one text per direction. The earliest notice is the group;
 * it points at itself. `null` when there is neither; the notice then stands
 * on its own.
 *
 * Deliberately no proximity, no text comparison and no chaining across
 * notices or incidents: an audit over two weeks of the live feed found that
 * those rules joined unrelated incidents (ADR-0044, Nachtrag 2026-11-16).
 * `related` already demands a shared line, a shared cause and overlapping
 * time; the partner rule adds the short start gap and links to the first
 * notice only, never through a third one.
 *
 * Takes the candidates before findRelated's MAX_RELATED cut, so the closest
 * one cannot be cut off. A partner's own message is looked up among the same
 * candidates (they share a line with this notice).
 */
export function stopNoticeParent(
  subject: RelationSubject,
  candidates: readonly RelationSubject[],
): string | null {
  const message = closestMessage(subject, candidates)
  if (message !== null) return message.publicId
  if (!subject.isStopNotice) return null

  let partner: RelationSubject | null = null
  for (const candidate of candidates) {
    if (!candidate.isStopNotice || candidate.status !== 'active') continue
    if (!startsBefore(candidate, subject)) continue
    if (startOf(subject) - startOf(candidate) > STOP_NOTICE_PARTNER_WINDOW_MS) continue
    if (relate(subject, candidate) === null) continue
    if (partner !== null && !startsBefore(candidate, partner)) continue
    const others = candidates.filter((c) => c.publicId !== candidate.publicId)
    if (closestMessage(candidate, others) !== null) continue
    partner = candidate
  }
  return partner?.publicId ?? null
}

/** Line breaks of the display become spaces — the text is one sentence. */
function flatten(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

// A line name as Wiener Linien writes it: "26E", "5B", "U6", "N31", "D", "80A".
const LINE_TOKEN = '[A-Za-z]?\\d{1,3}[A-Za-z]?|[DO]'
const LINE_LIST = `(?:${LINE_TOKEN})(?:\\s*(?:,|und|\\/)\\s*(?:${LINE_TOKEN}))*`
const MENTION = new RegExp(`\\b(?:Linien?|Ersatzbus(?:se)?)\\s+(${LINE_LIST})`, 'gi')

/**
 * The lines a notice text names after "Linie(n)" or "Ersatzbus", restricted
 * to names that exist as a line. Not a statement about cause: a text can name
 * a line as a mere location ("bei Linie 31"). In order of first mention.
 */
export function mentionedLines(text: string, knownLines: ReadonlySet<string>): string[] {
  const found: string[] = []
  for (const match of flatten(text).matchAll(MENTION)) {
    for (const token of match[1]!.split(/\s*(?:,|und|\/)\s*/i)) {
      const name = token.trim().toUpperCase()
      if (knownLines.has(name) && !found.includes(name)) {
        found.push(name)
      }
    }
  }
  return found
}

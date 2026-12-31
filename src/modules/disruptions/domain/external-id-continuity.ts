// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * ADR-0024, revised by ADR-0037: Wiener Linien reuses a `trafficInfo.name`/
 * `poi.name` value (our `external_id`) across unrelated real-world events.
 * For the automated per-stop messages this is structural, not occasional:
 * `R<rbl>-<LineID>` names a *slot* ("this stop on this line"), and every new
 * event at that stop reuses it. `disruptions-repository.ts`'s known-entries
 * path would otherwise treat any content change on a known external_id as
 * a continuation of the same event and overwrite the existing Disruption's
 * title/description in place.
 *
 * This is a hard invariant, made mechanical: the history of
 * one Disruption may only contain versions of one real event. When a reused
 * external_id carries a different event, the old ExternalReference is
 * retired and a new Disruption with a fresh ExternalReference is created;
 * the historical record is left untouched.
 *
 * Rules, in this order:
 *
 *  0. Word-identical resumption (Nachtrag 2026-11, word-identical-
 *     resumption.ts): a `deleted` or `absent` member that reappears with
 *     unchanged content right after its regular end → resumed. Narrow on
 *     purpose; everything else still falls through to rules 1 and 2.
 *  1. `deleted` → diverged. A formally concluded Disruption can never be a
 *     genuine continuation of whatever now reuses its id (legacy encoded the
 *     same rule as `WHERE wl_id = ? AND deleted = 0`).
 *  2. Confirmed absence → diverged, even with identical text. "Confirmed"
 *     means the existing member-presence state machine (ADR-0035,
 *     member-lifecycle.ts#planMemberPresence) already marked this member
 *     `absent`: it was missing from two consecutive snapshots that the
 *     deletion guard accepted. A failed, skipped or guard-blocked import
 *     never advances that state, so an outage on our side or the provider's
 *     can never fake an absence. There is deliberately no second definition
 *     of "missing" here, and no time gap based on `last_seen_at`.
 *  3. Unchanged content → continuous (a plain resync). "Content" is the
 *     title, the description and the set of related lines
 *     (hasMemberContentChanged) — a slot whose text stays the same while its
 *     lines switch to a disjoint set must still reach rule 4.
 *  4. Changed content naming a *different* event (event-cause.ts: disjoint
 *     causes from the title, or disjoint line sets) → diverged. This is the
 *     live line-18 case: a slot observed on every tick switching from
 *     Rettungseinsatz to Polizeieinsatz to Veranstaltung.
 *  5. Otherwise (same cause, or no evidence either way) → continuous.
 *
 * What no longer decides anything (ADR-0037): the feed category (WL puts
 * almost every acute message into category 3, so "same category ⇒ same
 * event" is exactly what let the mixing happen), the age of the content,
 * the time since the last sighting, and a passed provider end time on its
 * own — a slot that keeps being delivered is not split because its end time
 * was exceeded or corrected.
 *
 * Pure function — no DB access — see external-id-continuity.test.ts.
 */

import { assessEventIdentity, eventLineSet } from './event-cause.js'
import type { EventContent } from './event-cause.js'

/**
 * This member's own presence before this tick (member-lifecycle.ts):
 *  - `present`: seen in the last accepted snapshot;
 *  - `pending`: missing from exactly one accepted snapshot — not confirmed;
 *  - `absent`: missing from two consecutive accepted snapshots — confirmed;
 *  - `undefined`: pre-ADR-0035 reference without any member state.
 */
export type MemberPresenceState = 'present' | 'pending' | 'absent'

export interface ExternalIdContinuityInput {
  previous: {
    status: 'active' | 'deleted'
    presence: MemberPresenceState | undefined
    /**
     * This member's own last known content. `null` when it is not known
     * (see disruptions-repository.ts for the narrow legacy fallback) — the
     * event-identity rule then has no evidence and does not fire.
     */
    content: EventContent | null
    /**
     * Word-identical resumption (word-identical-resumption.ts): the slot
     * re-issues the very same notice right after its regular end. Only
     * consulted where rules 1/2 would otherwise split.
     */
    resumable?: boolean
  }
  incoming: {
    content: EventContent
    /** Whether this member's content hash differs from its last write. */
    contentChanged: boolean
  }
}

/**
 * `resumed`: a concluded or absent member comes back word-identical after its
 * regular end — the Disruption continues (and is reactivated) instead of
 * splitting. Treated like `continuous` by the import.
 */
export type ExternalIdContinuity = 'continuous' | 'resumed' | 'diverged'

/**
 * `incoming.contentChanged` for assessExternalIdContinuity: whether this
 * member's content differs from its own last known content. Compares title,
 * description and the related line set (order and duplicates ignored); the
 * line set matters because event-cause.ts treats disjoint lines as another
 * event. No previous content counts as changed — rule 4 then has no
 * evidence and stays silent.
 */
export function hasMemberContentChanged(
  previous: EventContent | null,
  incoming: EventContent,
): boolean {
  if (previous === null) return true
  if (previous.title !== incoming.title || previous.description !== incoming.description) {
    return true
  }
  const previousLines = eventLineSet(previous.lineNames)
  const incomingLines = eventLineSet(incoming.lineNames)
  return (
    previousLines.size !== incomingLines.size ||
    [...previousLines].some((name) => !incomingLines.has(name))
  )
}

export function assessExternalIdContinuity(input: ExternalIdContinuityInput): ExternalIdContinuity {
  const concluded = input.previous.status === 'deleted' || input.previous.presence === 'absent'
  if (concluded && input.previous.resumable === true && !input.incoming.contentChanged) {
    return 'resumed'
  }
  if (input.previous.status === 'deleted') {
    return 'diverged'
  }
  if (input.previous.presence === 'absent') {
    return 'diverged'
  }
  if (!input.incoming.contentChanged) {
    return 'continuous'
  }
  if (
    input.previous.content !== null &&
    assessEventIdentity(input.previous.content, input.incoming.content) === 'different'
  ) {
    return 'diverged'
  }
  return 'continuous'
}

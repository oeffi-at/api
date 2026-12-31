// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The one canonical lifecycle rule for disruptions and their grouped members
 * — see docs/adr/0035-disruption-lifecycle-member-state.md.
 *
 * A grouped Disruption aggregates several raw feed entries (members, one
 * external_references row each). aggregateGroupTimes() in
 * disruptions-repository.ts folds their times into the public row for
 * display and versioning — its max(non-null) is NOT lifecycle evidence:
 * "23:00 + unknown" would read as "23:00". Everything that decides whether
 * an event has (expectedly) ended goes through the functions here instead,
 * judged on each member's own persisted, unaggregated state
 * (disruption_member_state).
 *
 * Pure functions — no clock, no DB — see member-lifecycle.test.ts. The read
 * path mirrors effectiveGroupEnd in SQL (lifecycle-sql.ts); the integration
 * tests check both agree.
 */

export interface MemberTimes {
  endTime: Date | null
  resumeTime: Date | null
  /**
   * The member's own start — only used to recognise an implausible resume
   * forecast (see effectiveMemberEnd). Absent/`null` = unknown, no check.
   */
  startTime?: Date | null
}

export interface MemberPresence {
  /** Still part of the current event — pending members (missingSinceAt set) still count. */
  isPresent: boolean
  missingSinceAt: Date | null
}

export type MemberState = MemberTimes & MemberPresence

/**
 * When one member is expected to have ended, or `null` when that is unknown.
 *
 *  - Elevator notices never have one: their start/end are Wiener Linien's
 *    next scheduled repair slot, not the outage's end (see the kind_meta
 *    description in api/v1/disruptions.route.ts).
 *  - A known resume time decides on its own — deliberately even when an end
 *    time is also set and lies later (end 23:00, resume 22:00 → 22:00):
 *    `resume_time` is the provider's forecast of when regular service
 *    resumes, the more specific and more current statement about the event
 *    itself; `end_time` is the message's validity/planning window and only
 *    counts when there is no resume forecast. An end that turns out too
 *    early is caught by freshness, not by a later time: a member the feed
 *    still reports is never missing (import), and a disruption seen after its
 *    end is shown as active again (UI, `last_seen_at`).
 *  - A resume time that is not after the member's own start is no forecast
 *    and is ignored (then `end_time` decides, or the end stays unknown).
 *    Wiener Linien sends `time.resume` equal to `time.start` for some
 *    ongoing disruptions (real: "D, 1, 2, 71: Aktuelle Wetterlage",
 *    2026-11-19 — start = resume = 19:23, no end), which otherwise read as
 *    "ends the moment it begins".
 *  - An end before the member's own start is ignored the same way
 *    (plausibleEndTime).
 *  - Neither known → unknown.
 */
export function effectiveMemberEnd(kind: string, times: MemberTimes): Date | null {
  if (kind === 'elevator') {
    return null
  }
  return plausibleResumeTime(times) ?? plausibleEndTime(times)
}

/**
 * `endTime`, unless it lies before a known `startTime` — then the feed
 * contradicts itself and the end is unknown (Nachtrag 2026-12-04 zu
 * ADR-0035). Real: „Demonstration“ 22.10., start 16:00 (planned), end 13:44;
 * „1: Gleisbauarbeiten“ start 27.10., end 20.10. Equal is kept: a message
 * may end the minute it starts. Mirrored in lifecycle-sql.ts and in the
 * public `end_time`.
 */
export function plausibleEndTime(times: Pick<MemberTimes, 'startTime' | 'endTime'>): Date | null {
  const { endTime, startTime } = times
  if (endTime == null) {
    return null
  }
  if (startTime != null && endTime.getTime() < startTime.getTime()) {
    return null
  }
  return endTime
}

/** `resumeTime`, unless it does not lie after a known `startTime`. Mirrored in lifecycle-sql.ts. */
export function plausibleResumeTime(times: MemberTimes): Date | null {
  const { resumeTime, startTime } = times
  if (resumeTime === null) {
    return null
  }
  if (startTime != null && resumeTime.getTime() <= startTime.getTime()) {
    return null
  }
  return resumeTime
}

/**
 * The expected end of a whole grouped disruption: only when every current
 * member can have ended.
 *
 *  - `members` are the disruption's references (the import passes the
 *    non-retired ones); `null` stands for a member without any persisted
 *    state (pre-ADR-0035 data) — unknown.
 *  - Members no longer present (two accepted snapshots without them, see
 *    planMemberPresence) are ignored; pending ones still count.
 *  - An event that ended by disappearing has no present member left; its
 *    last composition — the members that went missing last (latest
 *    `missingSinceAt`) — then decides, so an archived event keeps its end.
 *  - Elevator → `null`; no member → `null`; any member of the deciding set
 *    without an effective end → `null`; otherwise the latest member end.
 */
export function effectiveGroupEnd(
  kind: string,
  members: ReadonlyArray<MemberState | null>,
): Date | null {
  if (kind === 'elevator') {
    return null
  }
  if (members.some((m) => m === null)) {
    // Without state a member is unknown — and, having no presence either,
    // counts as present.
    return null
  }
  const known = members as ReadonlyArray<MemberState>
  let deciding = known.filter((m) => m.isPresent)
  if (deciding.length === 0) {
    let lastMissing: Date | null = null
    for (const m of known) {
      if (m.missingSinceAt !== null && (lastMissing === null || m.missingSinceAt > lastMissing)) {
        lastMissing = m.missingSinceAt
      }
    }
    deciding =
      lastMissing === null
        ? []
        : known.filter((m) => m.missingSinceAt?.getTime() === lastMissing.getTime())
  }
  if (deciding.length === 0) {
    return null
  }
  let latest: Date | null = null
  for (const member of deciding) {
    const end = effectiveMemberEnd(kind, member)
    if (end === null) {
      return null
    }
    if (latest === null || end > latest) {
      latest = end
    }
  }
  return latest
}

/** True when the group's effective end is known and not after `observedAt`. */
export function isGroupExpectedExpired(
  kind: string,
  members: ReadonlyArray<MemberState | null>,
  observedAt: Date,
): boolean {
  const end = effectiveGroupEnd(kind, members)
  return end !== null && end.getTime() <= observedAt.getTime()
}

/**
 * Next presence of one member after an import tick, or `null` for "leave it
 * as it is" (only ever returned when there is nothing to write).
 *
 * Positive information is always taken over; negative information needs two
 * consecutive accepted snapshots, so a single flapping or truncated tick can
 * never drop a member from the lifecycle:
 *
 *  - seen → present, not missing (also on a guard-blocked tick);
 *  - not seen, snapshot not accepted by the deletion guard → unchanged —
 *    neither starts nor advances the missing state, nor resets it;
 *  - not seen, accepted, not yet missing (or no state at all) → pending:
 *    still present, `missingSinceAt = observedAt`;
 *  - not seen, accepted, already missing since an earlier accepted tick →
 *    absent.
 */
export function planMemberPresence(
  previous: MemberPresence | null,
  seen: boolean,
  snapshotAccepted: boolean,
  observedAt: Date,
): MemberPresence | null {
  if (seen) {
    return { isPresent: true, missingSinceAt: null }
  }
  if (!snapshotAccepted) {
    return null
  }
  if (previous === null || (previous.isPresent && previous.missingSinceAt === null)) {
    return { isPresent: true, missingSinceAt: observedAt }
  }
  if (!previous.isPresent) {
    return null
  }
  if (previous.missingSinceAt !== null && previous.missingSinceAt < observedAt) {
    return { isPresent: false, missingSinceAt: previous.missingSinceAt }
  }
  return null
}

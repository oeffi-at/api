// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Detects a Wiener Linien group whose members have drifted apart —
 * legacy's "kill group" step in merge_traffic_infos.php
 * ("Gruppen werden aufgelöst, wenn die Hashes
 * der Mitglieder divergieren"), never ported when this system was
 * rebuilt (domain/grouping.ts's own module comment: "There is deliberately
 * no direct analog to that legacy step here"). See
 * docs/adr/0028-group-split.md for why this gap matters in practice:
 * without it, once Wiener Linien's `trafficInfoList` groups several feed
 * entries under one Disruption (grouping.ts's planGrouping, or ADR-0015's
 * duplicate-consolidation counterpart), that grouping is permanent even
 * after the members' actual content has nothing left in common — a
 * reported "weird history" turned out to be exactly this:
 * one Disruption absorbing a road-accident report, then, weeks later, a
 * completely unrelated construction closure, because both happened to
 * attach to the same already-existing group.
 *
 * The predicate mirrors planGrouping/planConsolidation's own clustering
 * (group by computeGroupingKey), applied in the opposite direction: those
 * two ask "should these separate rows become one?"; this asks "does this
 * already-one group still deserve to be one?". Whichever member has been
 * part of the group the longest (earliest `first_seen_at`, the same
 * "oldest wins" convention ADR-0015 already uses for which side of a merge
 * becomes canonical) keeps the existing Disruption; every other member
 * still present is split out.
 *
 * Pure function — no DB access — see group-split.test.ts.
 */

import { parseGroupingKey } from './content-hash.js'

export interface GroupMember {
  externalId: string
  groupingKey: string
  /** Unix seconds this member's ExternalReference was first created. */
  firstSeenSeconds: number
}

export type GroupSplitDecision =
  | { type: 'keep'; externalId: string }
  /** This member's grouping key no longer matches the group's surviving key — it needs its own Disruption going forward. */
  | { type: 'split'; externalId: string }

export function planGroupSplit(members: GroupMember[]): GroupSplitDecision[] {
  if (members.length <= 1) {
    return members.map((m) => ({ type: 'keep', externalId: m.externalId }))
  }

  const distinctKeys = new Set(members.map((m) => m.groupingKey))
  if (distinctKeys.size <= 1) {
    return members.map((m) => ({ type: 'keep', externalId: m.externalId }))
  }

  const survivor = members.reduce((oldest, m) =>
    m.firstSeenSeconds < oldest.firstSeenSeconds ? m : oldest,
  )

  return members.map((m) => ({
    type: m.groupingKey === survivor.groupingKey ? 'keep' : 'split',
    externalId: m.externalId,
  }))
}

export interface PersistedGroupMember {
  externalId: string
  /** `null` = this member's own ExternalReference has never been written since migration 20260917110000 — its real grouping key is simply unknown. */
  groupingKey: string | null
  firstSeenSeconds: number
}

/**
 * Resolves each persisted member's best-known grouping key — this tick's
 * fresh value if it reimported just now, else its last persisted value —
 * and runs planGroupSplit only over members whose key is actually known and
 * comparable.
 *
 * Deliberately does NOT fall back an unresolved (`null`) member to the
 * group's shared, "last writer wins" `disruptions.grouping_key`: that
 * column reflects whichever member happens to reimport most often, so
 * using it as a stand-in for a silent member's own key can make a
 * genuinely diverged member look identical to the group's most active
 * writer and mask the very divergence this check exists to find (see
 * docs/adr/0029-diverged-group-backfill.md). An unresolved member is
 * excluded from the comparison instead — it is left exactly where it is
 * until its own key becomes known, matching ADR-0028's documented,
 * accepted "member stays in its old group until it reappears" behavior.
 *
 * ADR-0037: keys carry a format version (content-hash.ts#parseGroupingKey).
 * The same text hashes differently in the legacy and the v2 format, so keys
 * are only ever compared within one version: when any member has a v2 key,
 * only the v2 members are compared and the legacy ones are left untouched
 * (reported via legacyKeyExternalIds, never treated as "no information");
 * a group whose known keys are all legacy is compared among itself, which
 * is as valid as it was before.
 *
 * Shared by importDisruptionsBatch's live per-tick check and the one-off
 * backfill CLI (ADR-0029), so both apply the identical rule.
 */
export function resolveGroupSplitDecisions(
  persistedMembers: PersistedGroupMember[],
  freshKeyByExternalId: Map<string, string>,
): GroupSplitDecision[] {
  return planGroupSplit(comparableMembers(persistedMembers, freshKeyByExternalId).compared)
}

/** External ids left out of the comparison because their key is in the older (legacy) format. */
export function legacyKeyExternalIds(
  persistedMembers: PersistedGroupMember[],
  freshKeyByExternalId: Map<string, string>,
): string[] {
  return comparableMembers(persistedMembers, freshKeyByExternalId).legacy.map((m) => m.externalId)
}

function comparableMembers(
  persistedMembers: PersistedGroupMember[],
  freshKeyByExternalId: Map<string, string>,
): { compared: GroupMember[]; legacy: GroupMember[] } {
  const resolved = persistedMembers
    .map((m) => ({
      ...m,
      groupingKey: freshKeyByExternalId.get(m.externalId) ?? m.groupingKey,
    }))
    .filter((m): m is GroupMember => m.groupingKey !== null)
  const v2 = resolved.filter((m) => parseGroupingKey(m.groupingKey).version === 'v2')
  if (v2.length === 0) return { compared: resolved, legacy: [] }
  return {
    compared: v2,
    legacy: resolved.filter((m) => parseGroupingKey(m.groupingKey).version === 'legacy'),
  }
}

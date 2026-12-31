// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Backlog side of the word-identical follow-up rule (word-identical-
 * resumption.ts, Nachtrag 2026-11 zu ADR-0024/ADR-0037): before the import
 * resumed such re-issues, every day of a long-running construction stop
 * notice became its own Disruption. This plans which persisted Disruptions
 * form such a chain, so the maintenance CLI (merge-word-identical-follow-ups)
 * can fold each chain into its oldest member.
 *
 * Two Disruptions are linked when the later one was created from an
 * external_id the earlier one had (the ADR-0024 split leaves exactly that
 * trace: a retired reference on the earlier one) and the later one is
 * exactly what the import would now have resumed instead — the same
 * isWordIdenticalResumption rule, judged on the persisted rows:
 *
 *  - same provider, kind, category, lines, title and description;
 *  - not an elevator, not news;
 *  - the earlier one was concluded no earlier than its effective end
 *    (resume ?? end) minus the tolerance;
 *  - the later one was first seen after that conclusion and no later than
 *    the first 08:00 Vienna after the effective end.
 *
 * Links are joined transitively (union–find): day 1 → day 2 → day 3 is one
 * chain. Each chain is folded into its oldest member (first seen), which
 * keeps its slug; every other slug becomes a redirect.
 *
 * Pure function — no DB access — see follow-up-chains.test.ts.
 */

import { eventLineSet } from './event-cause.js'
import { isWordIdenticalResumption } from './word-identical-resumption.js'

export interface FollowUpCandidate {
  id: number
  publicId: string
  providerId: string
  kind: string
  categoryId: number
  isNews: boolean
  status: 'active' | 'deleted'
  title: string
  description: string
  groupingKey: string
  lineNames: readonly string[]
  /** Every external_id this Disruption has (had), retired or not. */
  externalIds: readonly string[]
  firstSeenAt: Date
  deletedAt: Date | null
  endTime: Date | null
  resumeTime: Date | null
}

export interface FollowUpChain {
  canonical: FollowUpCandidate
  /** Ordered by first sighting. */
  followUps: FollowUpCandidate[]
}

function sameLines(a: readonly string[], b: readonly string[]): boolean {
  const aSet = eventLineSet(a)
  const bSet = eventLineSet(b)
  return aSet.size === bSet.size && [...aSet].every((line) => bSet.has(line))
}

/** Whether `later` is a word-identical re-issue of the concluded `earlier`. */
export function isFollowUpOf(earlier: FollowUpCandidate, later: FollowUpCandidate): boolean {
  if (earlier.id === later.id) return false
  if (earlier.status !== 'deleted' || earlier.deletedAt === null) return false
  if (earlier.providerId !== later.providerId || earlier.categoryId !== later.categoryId) {
    return false
  }
  if (earlier.kind !== later.kind || earlier.isNews !== later.isNews) return false
  if (!earlier.externalIds.some((id) => later.externalIds.includes(id))) return false
  if (later.firstSeenAt.getTime() < earlier.deletedAt.getTime()) return false
  const contentChanged =
    earlier.title !== later.title ||
    earlier.description !== later.description ||
    !sameLines(earlier.lineNames, later.lineNames)
  return isWordIdenticalResumption({
    kind: earlier.kind,
    isNews: earlier.isNews,
    previousGroupingKey: earlier.groupingKey,
    incomingGroupingKey: later.groupingKey,
    previousContentKnown: true,
    contentChanged,
    endTime: earlier.endTime,
    resumeTime: earlier.resumeTime,
    endedAt: earlier.deletedAt,
    observedAt: later.firstSeenAt,
  })
}

function byFirstSeen(a: FollowUpCandidate, b: FollowUpCandidate): number {
  return a.firstSeenAt.getTime() - b.firstSeenAt.getTime() || a.id - b.id
}

export function planFollowUpChains(candidates: readonly FollowUpCandidate[]): FollowUpChain[] {
  const parent = new Map<number, number>()
  const find = (id: number): number => {
    let root = id
    while (parent.get(root) !== root) root = parent.get(root)!
    // Path compression.
    let node = id
    while (parent.get(node) !== root) {
      const next = parent.get(node)!
      parent.set(node, root)
      node = next
    }
    return root
  }
  for (const c of candidates) parent.set(c.id, c.id)

  // Only candidates sharing an external_id can link — bucket by it instead
  // of comparing every pair of a provider's whole history.
  const byExternalId = new Map<string, FollowUpCandidate[]>()
  for (const c of candidates) {
    for (const externalId of new Set(c.externalIds)) {
      const list = byExternalId.get(externalId) ?? []
      list.push(c)
      byExternalId.set(externalId, list)
    }
  }
  for (const bucket of byExternalId.values()) {
    if (bucket.length < 2) continue
    const ordered = [...bucket].sort(byFirstSeen)
    for (let i = 0; i < ordered.length; i++) {
      for (let j = i + 1; j < ordered.length; j++) {
        if (isFollowUpOf(ordered[i]!, ordered[j]!)) {
          parent.set(find(ordered[j]!.id), find(ordered[i]!.id))
        }
      }
    }
  }

  const members = new Map<number, FollowUpCandidate[]>()
  for (const c of candidates) {
    const root = find(c.id)
    const list = members.get(root) ?? []
    list.push(c)
    members.set(root, list)
  }
  const chains: FollowUpChain[] = []
  for (const list of members.values()) {
    if (list.length < 2) continue
    const [canonical, ...followUps] = list.sort(byFirstSeen)
    chains.push({ canonical: canonical!, followUps })
  }
  return chains.sort((a, b) => byFirstSeen(a.canonical, b.canonical))
}

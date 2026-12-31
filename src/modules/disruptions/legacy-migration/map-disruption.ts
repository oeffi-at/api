// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { computeGroupingKey } from '../domain/content-hash.js'
import { CLASSIFIER_VERSION, classifyDisruptionKind } from '../domain/kind-classifier.js'
import type { DisruptionKind } from '../domain/kind-classifier.js'
import { isNewsDisplayCategory } from '../domain/category-scope.js'
import { classifyStopChange } from '../domain/stop-change-classifier.js'
import type { ElevatorAttributes } from '../provider.js'
import type { VersionState } from './version-timeline.js'

/**
 * Computes the disruption-level derived fields a migrated legacy disruption
 * needs beyond its reconstructed content timeline (version-timeline.ts) —
 * mirrors what modules/disruptions/normalizer.ts computes for a live feed
 * entry, reusing the exact same pure domain functions so migrated and
 * live-imported disruptions are classified identically.
 *
 * `priority`/`owner` (Wiener-Linien-raw, no canonical column — see
 * content-hash.ts's module doc) and elevator `kind_meta` are taken from one
 * "anchor" member: the one with the latest `timestampCreated`, i.e. whichever
 * member most recently produced the disruption's current content. Other
 * members' elevator rows are historical duplicates and dropped (see the
 * Phase 3 migration plan's mapping decisions).
 *
 * Pure function — no DB access — see map-disruption.test.ts.
 */

export interface MapDisruptionMember {
  trafficInfoId: number
  timestampCreated: Date
  priority: number | null
  owner: string | null
}

export interface MapDisruptionInput {
  categoryId: number
  /** The last state of this disruption's reconstructed timeline (version-timeline.ts) — active or deleted. */
  finalState: VersionState
  /** Every member contributing to this disruption (a standalone disruption has exactly one). */
  members: MapDisruptionMember[]
  lineNames: string[]
  elevatorByTrafficInfoId: Map<number, ElevatorAttributes>
}

export interface SlugContext {
  lineNames: string[]
  title: string
  startTimeSeconds: number | null
}

export interface MappedDisruptionSpec {
  kind: DisruptionKind
  classifierVersion: number
  isNews: boolean
  isStopChange: boolean
  groupingKey: string
  providerMeta: Record<string, unknown>
  slugContext: SlugContext
  kindMeta: ElevatorAttributes | null
}

function pickAnchorMember(members: MapDisruptionMember[]): MapDisruptionMember {
  return members.reduce((latest, candidate) =>
    candidate.timestampCreated.getTime() > latest.timestampCreated.getTime() ? candidate : latest,
  )
}

export function mapToDisruptionSpec(input: MapDisruptionInput): MappedDisruptionSpec {
  const { categoryId, finalState, members, lineNames, elevatorByTrafficInfoId } = input
  const anchor = pickAnchorMember(members)

  const resumeTimeSeconds = finalState.resumeTime
    ? Math.floor(finalState.resumeTime.getTime() / 1000)
    : null
  const kind = classifyDisruptionKind(categoryId, finalState.title, resumeTimeSeconds)
  const isStopChange = classifyStopChange(finalState.title)

  const groupingKey = computeGroupingKey({
    categoryId,
    priority: anchor.priority,
    owner: anchor.owner,
    title: finalState.title,
    description: finalState.description,
    deleted: finalState.status === 'deleted',
  })

  const startTimeSeconds = finalState.startTime
    ? Math.floor(finalState.startTime.getTime() / 1000)
    : null

  return {
    kind,
    classifierVersion: CLASSIFIER_VERSION,
    isNews: isNewsDisplayCategory(categoryId),
    isStopChange,
    groupingKey,
    providerMeta: { priority: anchor.priority, owner: anchor.owner },
    slugContext: { lineNames, title: finalState.title, startTimeSeconds },
    kindMeta: elevatorByTrafficInfoId.get(anchor.trafficInfoId) ?? null,
  }
}

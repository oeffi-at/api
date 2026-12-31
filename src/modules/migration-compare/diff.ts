// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { ComparableDisruption } from './comparable-disruption.js'
import { matchDisruptions } from './matcher.js'

export interface AggregateCounts {
  total: number
  deleted: number
  active: number
  byKind: Record<string, number>
}

export interface FieldDiff {
  /** Match key context for a human reading the report — not a stable identifier. */
  title: string
  field: keyof ComparableDisruption
  legacy: unknown
  v1: unknown
}

export interface ComparisonReport {
  legacyAggregate: AggregateCounts
  v1Aggregate: AggregateCounts
  matchedCount: number
  unmatchedLegacyCount: number
  unmatchedV1Count: number
  fieldDiffs: FieldDiff[]
}

function aggregate(items: ComparableDisruption[]): AggregateCounts {
  const byKind: Record<string, number> = {}
  let deleted = 0
  for (const d of items) {
    byKind[d.kind] = (byKind[d.kind] ?? 0) + 1
    if (d.deleted) deleted += 1
  }
  return { total: items.length, deleted, active: items.length - deleted, byKind }
}

function arraysEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

/** Fields compared for matched pairs — `title` itself is the match key, never diffed against itself. */
const COMPARED_FIELDS = [
  'startTimeEpoch',
  'endTimeEpoch',
  'kind',
  'categoryTitle',
  'deleted',
] as const satisfies ReadonlyArray<keyof ComparableDisruption>

export function buildComparisonReport(
  legacy: ComparableDisruption[],
  v1: ComparableDisruption[],
): ComparisonReport {
  const { matched, unmatchedLegacy, unmatchedV1 } = matchDisruptions(legacy, v1)

  const fieldDiffs: FieldDiff[] = []
  for (const pair of matched) {
    for (const field of COMPARED_FIELDS) {
      if (pair.legacy[field] !== pair.v1[field]) {
        fieldDiffs.push({
          title: pair.legacy.title,
          field,
          legacy: pair.legacy[field],
          v1: pair.v1[field],
        })
      }
    }
    if (!arraysEqual(pair.legacy.lineNames, pair.v1.lineNames)) {
      fieldDiffs.push({
        title: pair.legacy.title,
        field: 'lineNames',
        legacy: pair.legacy.lineNames,
        v1: pair.v1.lineNames,
      })
    }
  }

  return {
    legacyAggregate: aggregate(legacy),
    v1Aggregate: aggregate(v1),
    matchedCount: matched.length,
    unmatchedLegacyCount: unmatchedLegacy.length,
    unmatchedV1Count: unmatchedV1.length,
    fieldDiffs,
  }
}

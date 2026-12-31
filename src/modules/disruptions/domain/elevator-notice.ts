// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Tells a planned elevator service window apart from an elevator outage
 * (ADR-0046). Derived at read time from the source category — no
 * migration, no backfill, no text heuristics.
 *
 * Wiener Linien deliver elevator notices through two feeds with two
 * category names of their own:
 *
 * - newsList, category `-1` "Aufzugsservice": a scheduled service slot with
 *   its own window (`attributes.ausVon`/`ausBis`, see
 *   providers/wiener-linien/mapping.ts) → `maintenance`.
 * - trafficInfoList, categories `1` and `9701` (historical) "Aufzugsstörungen"
 *   → `outage`.
 *
 * Everything that is not `kind: "elevator"` is `null`. An elevator from an
 * unknown category is `null` too — never guessed (same discipline as
 * kind-classifier.ts).
 */

export const ELEVATOR_NOTICE = {
  MAINTENANCE: 'maintenance',
  OUTAGE: 'outage',
} as const

export type ElevatorNotice = (typeof ELEVATOR_NOTICE)[keyof typeof ELEVATOR_NOTICE]

const MAINTENANCE_CATEGORY_IDS: ReadonlySet<number> = new Set([-1])
const OUTAGE_CATEGORY_IDS: ReadonlySet<number> = new Set([1, 9701])

export function classifyElevatorNotice(kind: string, categoryId: number): ElevatorNotice | null {
  if (kind !== 'elevator') {
    return null
  }
  if (MAINTENANCE_CATEGORY_IDS.has(categoryId)) {
    return ELEVATOR_NOTICE.MAINTENANCE
  }
  if (OUTAGE_CATEGORY_IDS.has(categoryId)) {
    return ELEVATOR_NOTICE.OUTAGE
  }
  return null
}

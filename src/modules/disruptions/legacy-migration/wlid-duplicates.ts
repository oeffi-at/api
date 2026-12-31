// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto'

/**
 * Pure building blocks of the read-only legacy `wl_id` report
 * (cli/report-legacy-wlid-duplicates.ts). Kept free of any I/O so they are
 * unit-testable.
 *
 * Background: a `wl_id` is a slot in the Wiener Linien feed, not an event id.
 * The legacy importer matches an existing row by `wl_id = ? AND deleted = 0`,
 * so a notice that disappeared from the feed and later reappeared becomes a
 * new row by design — and the report shows that this is the normal case
 * (most rows belong to a wl_id with several rows, and two rows of one wl_id
 * were never alive at the same time). The copies are therefore not
 * necessarily duplicates: they often differ in their start/end window. This
 * module only describes what is there — three rule levels side by side
 * (how identical two rows are) and how long the rows lived — so no rule is
 * assumed; it does not say which rows are errors.
 */

/** A legacy `traffic_info` row, reduced to what the report needs. */
export interface LegacyDupRow {
  id: number
  wlId: string
  createdMs: number
  /** `timestamp_deleted`, null while the row was never deleted. */
  deletedMs: number | null
  /** wl_id + category + title + description + start + end. */
  strictKey: string
  /** wl_id + category + title + description (times ignored). */
  contentKey: string
}

export const RULE_LEVELS = ['strict', 'content', 'wlid'] as const
export type RuleLevel = (typeof RULE_LEVELS)[number]

export interface RawLegacyRow {
  id: number
  wlId: string | null
  createdAt: Date | null
  deletedAt: Date | null
  category: number | null
  title: string | null
  description: string | null
  startTime: Date | null
  endTime: Date | null
}

function digest(value: string): string {
  return createHash('sha1').update(value).digest('base64').slice(0, 16)
}

function ms(date: Date | null): number | null {
  if (date === null) return null
  const value = date.getTime()
  // mysql2 hands out Invalid Date for the legacy zero date ('0000-00-00').
  return Number.isNaN(value) ? null : value
}

/** `null` = the row cannot take part (no usable wl_id or creation time). */
export function toDupRow(raw: RawLegacyRow): LegacyDupRow | null {
  const wlId = raw.wlId?.trim() ?? ''
  const createdMs = ms(raw.createdAt)
  if (wlId === '' || createdMs === null) {
    return null
  }
  const content = digest(
    `${raw.category ?? ''}\u0000${raw.title ?? ''}\u0000${raw.description ?? ''}`,
  )
  const times = `${ms(raw.startTime) ?? ''}|${ms(raw.endTime) ?? ''}`
  return {
    id: raw.id,
    wlId,
    createdMs,
    deletedMs: ms(raw.deletedAt),
    contentKey: `${wlId}|${content}`,
    strictKey: `${wlId}|${content}|${times}`,
  }
}

function keyOf(row: LegacyDupRow, level: RuleLevel): string {
  if (level === 'strict') return row.strictKey
  if (level === 'content') return row.contentKey
  return row.wlId
}

export interface DupCluster {
  key: string
  /** Oldest first (created, then id). */
  rows: LegacyDupRow[]
}

/** Clusters with more than one row, for one rule level. */
export function clusterRows(rows: Iterable<LegacyDupRow>, level: RuleLevel): DupCluster[] {
  const byKey = new Map<string, LegacyDupRow[]>()
  for (const row of rows) {
    const key = keyOf(row, level)
    const list = byKey.get(key)
    if (list) list.push(row)
    else byKey.set(key, [row])
  }
  const clusters: DupCluster[] = []
  for (const [key, list] of byKey) {
    if (list.length > 1) {
      list.sort((a, b) => a.createdMs - b.createdMs || a.id - b.id)
      clusters.push({ key, rows: list })
    }
  }
  return clusters
}

const monthFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Vienna',
  year: 'numeric',
  month: '2-digit',
})

/** `YYYY-MM` in Vienna time. */
export function viennaMonth(ms: number): string {
  return monthFormat.format(new Date(ms)).slice(0, 7)
}

const dayFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Vienna',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

/** `YYYY-MM-DD` in Vienna time. */
export function viennaDay(ms: number): string {
  return dayFormat.format(new Date(ms))
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

export interface LevelSummary {
  clusters: number
  rowsInClusters: number
  /** Rows that would disappear if every cluster were folded into its oldest row. */
  removable: number
  largestCluster: number
  /** Removable rows per Vienna month of their creation. */
  removableByMonth: Record<string, number>
}

export function summarizeLevel(clusters: DupCluster[]): LevelSummary {
  const removableByMonth: Record<string, number> = {}
  let rowsInClusters = 0
  let largest = 0
  for (const cluster of clusters) {
    rowsInClusters += cluster.rows.length
    largest = Math.max(largest, cluster.rows.length)
    for (const row of cluster.rows.slice(1)) {
      const month = viennaMonth(row.createdMs)
      removableByMonth[month] = (removableByMonth[month] ?? 0) + 1
    }
  }
  return {
    clusters: clusters.length,
    rowsInClusters,
    removable: rowsInClusters - clusters.length,
    largestCluster: largest,
    removableByMonth,
  }
}

export interface LifecycleSummary {
  /** Consecutive copy pairs. */
  pairs: number
  /** The earlier copy was already deleted when the next one was created (delete → re-insert). */
  sequentialPairs: number
  /** The earlier copy was still alive when the next one was created. */
  overlappingPairs: number
  medianSecondsBetweenCreations: number | null
  /** Sequential pairs only: deletion of the earlier copy → creation of the next. */
  medianSecondsDeletedToReinserted: number | null
}

export function summarizeLifecycle(clusters: DupCluster[]): LifecycleSummary {
  let pairs = 0
  let sequential = 0
  const betweenCreations: number[] = []
  const deletedToReinserted: number[] = []
  for (const cluster of clusters) {
    for (let i = 1; i < cluster.rows.length; i += 1) {
      const prev = cluster.rows[i - 1]!
      const next = cluster.rows[i]!
      pairs += 1
      betweenCreations.push((next.createdMs - prev.createdMs) / 1000)
      if (prev.deletedMs !== null && prev.deletedMs <= next.createdMs) {
        sequential += 1
        deletedToReinserted.push((next.createdMs - prev.deletedMs) / 1000)
      }
    }
  }
  return {
    pairs,
    sequentialPairs: sequential,
    overlappingPairs: pairs - sequential,
    medianSecondsBetweenCreations: median(betweenCreations),
    medianSecondsDeletedToReinserted: median(deletedToReinserted),
  }
}

export interface TopWlId {
  wlId: string
  rows: number
  distinctStrict: number
  distinctContent: number
  firstCreated: string
  lastCreated: string
}

/** The wl_ids with the most rows, with how many different contents they carry. */
export function topWlIds(rows: Iterable<LegacyDupRow>, limit: number): TopWlId[] {
  const byWlId = new Map<string, LegacyDupRow[]>()
  for (const row of rows) {
    const list = byWlId.get(row.wlId)
    if (list) list.push(row)
    else byWlId.set(row.wlId, [row])
  }
  return [...byWlId.entries()]
    .filter(([, list]) => list.length > 1)
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([wlId, list]) => {
      const created = list.map((row) => row.createdMs)
      return {
        wlId,
        rows: list.length,
        distinctStrict: new Set(list.map((row) => row.strictKey)).size,
        distinctContent: new Set(list.map((row) => row.contentKey)).size,
        firstCreated: new Date(Math.min(...created)).toISOString(),
        lastCreated: new Date(Math.max(...created)).toISOString(),
      }
    })
}

/** The rows an application of `level` would remove (all but the oldest per cluster). */
export function removableRowIds(clusters: DupCluster[]): number[] {
  return clusters.flatMap((cluster) => cluster.rows.slice(1).map((row) => row.id))
}

export const LIFETIME_BUCKETS = [
  { label: '<5min', maxSeconds: 5 * 60 },
  { label: '5-15min', maxSeconds: 15 * 60 },
  { label: '15-60min', maxSeconds: 60 * 60 },
  { label: '1-6h', maxSeconds: 6 * 3600 },
  { label: '6-24h', maxSeconds: 24 * 3600 },
  { label: '>=24h', maxSeconds: Number.POSITIVE_INFINITY },
] as const

export type LifetimeUnit = 'day' | 'month'

export interface LifetimeRow {
  bucket: string
  rows: number
  distinctWlIds: number
  /** Rows that were deleted at some point (a lifetime is known). */
  deleted: number
  neverDeleted: number
  /** Deleted less than 15 minutes after their creation. */
  under15min: number
  medianLifetimeSeconds: number | null
}

export interface LifetimeSummary {
  unit: LifetimeUnit
  /** Rows per lifetime class over the whole window. */
  histogram: Record<string, number>
  neverDeleted: number
  /** `timestamp_deleted` before `timestamp_created` — excluded from the lifetimes. */
  inconsistent: number
  perBucket: LifetimeRow[]
}

/** Lifetime (created → deleted) per Vienna day or month, plus a histogram. */
export function summarizeLifetimes(
  rows: Iterable<LegacyDupRow>,
  unit: LifetimeUnit,
): LifetimeSummary {
  const histogram: Record<string, number> = Object.fromEntries(
    LIFETIME_BUCKETS.map((bucket) => [bucket.label, 0]),
  )
  const groups = new Map<
    string,
    { rows: number; wlIds: Set<string>; lifetimes: number[]; neverDeleted: number; under15: number }
  >()
  let neverDeleted = 0
  let inconsistent = 0

  for (const row of rows) {
    const key = unit === 'day' ? viennaDay(row.createdMs) : viennaMonth(row.createdMs)
    let group = groups.get(key)
    if (!group) {
      group = { rows: 0, wlIds: new Set(), lifetimes: [], neverDeleted: 0, under15: 0 }
      groups.set(key, group)
    }
    group.rows += 1
    group.wlIds.add(row.wlId)

    if (row.deletedMs === null) {
      group.neverDeleted += 1
      neverDeleted += 1
      continue
    }
    const seconds = (row.deletedMs - row.createdMs) / 1000
    if (seconds < 0) {
      inconsistent += 1
      continue
    }
    group.lifetimes.push(seconds)
    if (seconds < 15 * 60) group.under15 += 1
    const bucket = LIFETIME_BUCKETS.find((candidate) => seconds < candidate.maxSeconds)!
    histogram[bucket.label] = (histogram[bucket.label] ?? 0) + 1
  }

  const perBucket = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([bucket, group]) => ({
      bucket,
      rows: group.rows,
      distinctWlIds: group.wlIds.size,
      deleted: group.lifetimes.length,
      neverDeleted: group.neverDeleted,
      under15min: group.under15,
      medianLifetimeSeconds: median(group.lifetimes),
    }))
  return { unit, histogram, neverDeleted, inconsistent, perBucket }
}

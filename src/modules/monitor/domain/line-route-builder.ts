// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Pure grouping/ordering logic for GET /v1/monitor/lines/{line}/route (see
 * docs/adr/0025-monitor-line-route.md for the original audit and
 * docs/adr/0038-line-route-variants.md for the variant classification).
 * No DB access here — monitor-repository.ts loads the raw rows and this
 * function turns them into the public directions/variants/stops shape.
 *
 * The raw rows (every `fahrwegverlaeufe.csv` pattern) stay untouched in
 * `monitor_platforms`; everything below is a read-time *display*
 * normalisation:
 *
 * - Direction: grouped by the explicit `direction` values that occur ("1"/
 *   "2" today). A pattern without a direction is not a direction of its own:
 *   when directed patterns exist, it becomes an `unassignedVariant`; only a
 *   line with no directed data at all falls back to one direction `''`
 *   (`directed: false`) so it stays visible. A directionless pattern is
 *   never assigned to direction 1 or 2 by guessing from shared stops.
 * - Variant: grouped by `wlLineId` plus the feed's `PatternID` (or only
 *   `wlLineId` for legacy rows) — the real, source-provided key that also
 *   separates the regular/Rufbus lines sharing one name (41A, 86A, …).
 * - Duplicates: different PatternIDs with exactly the same sequence of
 *   station visits (order and repeated visits preserved, several platforms
 *   at one position = one visit) are shown once; `sourcePatternIds` keeps
 *   every source id.
 * - Primary: per direction the lowest numeric PatternID among the valid
 *   variants — an *empirically observed* convention of the WL data set
 *   (2026-09-27), not a documented meaning of PatternID. When both
 *   directions' primaries mirror each other (reversed end points, ≥ 80 %
 *   shared stations) this is reported as `lowest_pattern_id_mirrored`, else
 *   `lowest_pattern_id_unmirrored`. The mirror check is a plausibility
 *   check only — it does not change the choice and does not prove it (see
 *   ADR-0038 for why a purely structural choice fails on real data).
 * - Order: directions by code ("1", "2", … numerically, then any other
 *   code) — never the DB row order, which the queries do not fix.
 * - Relation to the primary, from the stop sequence only: `short` (a
 *   contiguous part of it), `branch` (shares ≥ 2 consecutive stops, but
 *   leaves it), `other`. No claims such as "depot run".
 * - Stop merge: rows sharing BOTH the same station AND the same sort_order
 *   are one stop (several boarding platforms at one position). Matching by
 *   sort_order too, not just adjacency after sorting, keeps a loop line's
 *   later revisit of the same station a separate stop.
 * - Fall C safety net: two different stations on the same sort_order are a
 *   data contradiction — the variant is `ambiguous: true` with no stop list
 *   instead of an invented order.
 */

export interface LineRoutePlatformRow {
  platformId: number
  stationId: number
  stationName: string
  municipality: string
  lat: number
  lon: number
  rbl: number
  direction: string
  sortOrder: number
  wlLineId: number | null
  patternId?: string | null
  platformLabel: string | null
}

export interface LineRouteStop {
  stationId: number
  name: string
  municipality: string
  order: number
  rbls: number[]
  platformLabels: string[]
  lat: number
  lon: number
}

export type LineRouteRelation = 'primary' | 'short' | 'branch' | 'other'

export type LineRoutePrimaryBasis =
  'lowest_pattern_id_mirrored' | 'lowest_pattern_id_unmirrored' | 'longest_variant_fallback'

export interface LineRouteVariant {
  id: string
  label: string | null
  ambiguous: boolean
  stops: LineRouteStop[]
  isPrimary: boolean
  relation: LineRouteRelation
  from: string | null
  to: string | null
  /** Every source PatternID shown by this variant (exact duplicates merged), numerically sorted. */
  sourcePatternIds: string[]
}

export interface LineRouteDirection {
  code: string
  label: string | null
  from: string | null
  to: string | null
  /** False only for the fallback of a line whose source data has no direction at all. */
  directed: boolean
  primaryBasis: LineRoutePrimaryBasis | null
  variants: LineRouteVariant[]
}

export interface LineRoute {
  directions: LineRouteDirection[]
  /** Directionless source patterns of a line that also has directed ones — not a direction of their own. */
  unassignedVariants: LineRouteVariant[]
}

/** Minimum share of shared stations for the mirror plausibility check. */
const MIRROR_MIN_JACCARD = 0.8

interface VariantDraft {
  id: string
  wlLineId: number | null
  patternId: string | null
  ambiguous: boolean
  stops: LineRouteStop[]
  sourcePatternIds: string[]
}

function groupBy<T, K>(rows: T[], key: (row: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>()
  for (const row of rows) {
    const k = key(row)
    const group = groups.get(k)
    if (group) {
      group.push(row)
    } else {
      groups.set(k, [row])
    }
  }
  return groups
}

function buildStops(rows: LineRoutePlatformRow[]): { ambiguous: boolean; stops: LineRouteStop[] } {
  const sorted = [...rows].sort((a, b) =>
    a.sortOrder !== b.sortOrder ? a.sortOrder - b.sortOrder : a.platformId - b.platformId,
  )

  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!
    const curr = sorted[i]!
    if (curr.sortOrder === prev.sortOrder && curr.stationId !== prev.stationId) {
      // Two different stations claim the same position — a real data
      // contradiction (Fall C), not something to break the tie on by
      // guessing (e.g. platform id).
      return { ambiguous: true, stops: [] }
    }
  }

  const stops: LineRouteStop[] = []
  let run: LineRoutePlatformRow[] = []

  const flushRun = () => {
    if (run.length === 0) return
    const first = run[0]!
    stops.push({
      stationId: first.stationId,
      name: first.stationName,
      municipality: first.municipality,
      order: stops.length + 1,
      rbls: [...new Set(run.map((r) => r.rbl))],
      platformLabels: [
        ...new Set(run.map((r) => r.platformLabel).filter((l): l is string => l !== null)),
      ],
      lat: first.lat,
      lon: first.lon,
    })
    run = []
  }

  for (const row of sorted) {
    const first = run[0]
    // Merge requires the SAME sort_order, not just adjacency in the sorted
    // array: two rows can end up adjacent purely because
    // an intervening platform was filtered out (deleted/soft-deleted), even
    // though they're genuinely different positions in the route — e.g. a
    // loop line revisiting the same station later. Only an identical
    // sort_order is proof they're the same position (multiple platforms for
    // one stop), never an inference from position in the sorted list.
    if (
      first !== undefined &&
      (first.stationId !== row.stationId || first.sortOrder !== row.sortOrder)
    ) {
      flushRun()
    }
    run.push(row)
  }
  flushRun()

  return { ambiguous: false, stops }
}

function variantKey(row: LineRoutePlatformRow): string {
  const lineId = row.wlLineId ?? 'unknown'
  return row.patternId == null ? String(lineId) : `${lineId}:${row.patternId}`
}

/** Numeric PatternID, or null for legacy rows / non-numeric ids. */
function numericPatternId(patternId: string | null): number | null {
  if (patternId === null || !/^\d+$/.test(patternId)) return null
  return Number(patternId)
}

/** Numeric ids numerically first, then everything else lexically. */
function compareNumericAware(a: string | null, b: string | null): number {
  const na = numericPatternId(a)
  const nb = numericPatternId(b)
  if (na !== null && nb !== null) return na - nb
  if (na !== null) return -1
  if (nb !== null) return 1
  return (a ?? '').localeCompare(b ?? '')
}

const comparePatternIds = compareNumericAware
/** Direction codes: "1", "2", …, then any other code — independent of the DB row order. */
const compareDirectionCodes = compareNumericAware

function buildDrafts(rows: LineRoutePlatformRow[]): VariantDraft[] {
  return [...groupBy(rows, variantKey).entries()].map(([id, variantRows]) => {
    const first = variantRows[0]!
    const { ambiguous, stops } = buildStops(variantRows)
    const patternId = first.patternId ?? null
    return {
      id,
      wlLineId: first.wlLineId,
      patternId,
      ambiguous,
      stops,
      sourcePatternIds: patternId === null ? [] : [patternId],
    }
  })
}

/**
 * Exact duplicates: same source line and the same ordered station visits.
 * The lowest PatternID represents the merged variant; rbls/platform labels
 * are united per position, because duplicates may use other platforms.
 */
function mergeDuplicates(drafts: VariantDraft[]): VariantDraft[] {
  const merged = new Map<string, VariantDraft>()
  const result: VariantDraft[] = []
  const ordered = [...drafts].sort((a, b) => comparePatternIds(a.patternId, b.patternId))
  for (const draft of ordered) {
    if (draft.ambiguous) {
      result.push(draft)
      continue
    }
    const signature = JSON.stringify([draft.wlLineId, draft.stops.map((s) => s.stationId)])
    const existing = merged.get(signature)
    if (!existing) {
      const copy = { ...draft, stops: draft.stops.map((s) => ({ ...s })) }
      merged.set(signature, copy)
      result.push(copy)
      continue
    }
    existing.sourcePatternIds.push(...draft.sourcePatternIds)
    draft.stops.forEach((stop, index) => {
      const target = existing.stops[index]!
      target.rbls = [...new Set([...target.rbls, ...stop.rbls])]
      target.platformLabels = [...new Set([...target.platformLabels, ...stop.platformLabels])]
    })
  }
  for (const draft of result) {
    draft.sourcePatternIds = [...new Set(draft.sourcePatternIds)].sort(comparePatternIds)
  }
  return result
}

function isValid(draft: VariantDraft): boolean {
  return !draft.ambiguous && draft.stops.length >= 2
}

/** Per-direction choice; the basis is finalised at line level (mirror check). */
function choosePrimary(drafts: VariantDraft[]): {
  primary: VariantDraft | null
  byLowestPatternId: boolean
} {
  const valid = drafts.filter(isValid)
  const numbered = valid.filter((d) => numericPatternId(d.patternId) !== null)
  if (numbered.length > 0) {
    const primary = numbered.reduce((best, d) =>
      comparePatternIds(d.patternId, best.patternId) < 0 ? d : best,
    )
    return { primary, byLowestPatternId: true }
  }
  if (valid.length === 0) return { primary: null, byLowestPatternId: false }
  const primary = valid.reduce((best, d) =>
    d.stops.length > best.stops.length ||
    (d.stops.length === best.stops.length && d.id.localeCompare(best.id) < 0)
      ? d
      : best,
  )
  return { primary, byLowestPatternId: false }
}

function isContiguousPart(part: number[], whole: number[]): boolean {
  if (part.length === 0 || part.length > whole.length) return false
  outer: for (let start = 0; start + part.length <= whole.length; start++) {
    for (let i = 0; i < part.length; i++) {
      if (whole[start + i] !== part[i]) continue outer
    }
    return true
  }
  return false
}

function longestCommonRun(a: number[], b: number[]): number {
  let best = 0
  let previous = new Array<number>(b.length + 1).fill(0)
  for (let i = 1; i <= a.length; i++) {
    const current = new Array<number>(b.length + 1).fill(0)
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        current[j] = previous[j - 1]! + 1
        if (current[j]! > best) best = current[j]!
      }
    }
    previous = current
  }
  return best
}

function relationTo(draft: VariantDraft, primary: VariantDraft | null): LineRouteRelation {
  if (primary === null || draft.ambiguous || draft.stops.length < 2) return 'other'
  const own = draft.stops.map((s) => s.stationId)
  const main = primary.stops.map((s) => s.stationId)
  if (isContiguousPart(own, main)) return 'short'
  return longestCommonRun(own, main) >= 2 ? 'branch' : 'other'
}

function endpointsMirror(a: VariantDraft, b: VariantDraft): boolean {
  const aFirst = a.stops[0]!
  const aLast = a.stops.at(-1)!
  const bFirst = b.stops[0]!
  const bLast = b.stops.at(-1)!
  const same = (x: LineRouteStop, y: LineRouteStop) =>
    x.stationId === y.stationId || x.name === y.name
  return same(aFirst, bLast) && same(aLast, bFirst)
}

function mirrors(a: VariantDraft, b: VariantDraft): boolean {
  const aStations = new Set(a.stops.map((s) => s.stationId))
  const bStations = new Set(b.stops.map((s) => s.stationId))
  const shared = [...aStations].filter((id) => bStations.has(id)).length
  const union = new Set([...aStations, ...bStations]).size
  return endpointsMirror(a, b) && union > 0 && shared / union >= MIRROR_MIN_JACCARD
}

const RELATION_ORDER: Record<LineRouteRelation, number> = {
  primary: 0,
  short: 1,
  branch: 2,
  other: 3,
}

function finishVariants(drafts: VariantDraft[], primary: VariantDraft | null): LineRouteVariant[] {
  return drafts
    .map((draft): LineRouteVariant => {
      const isPrimary = draft === primary
      const from = draft.stops[0]?.name ?? null
      const to = draft.stops.at(-1)?.name ?? null
      return {
        id: draft.id,
        label: from !== null && to !== null ? `${from} → ${to}` : null,
        ambiguous: draft.ambiguous,
        stops: draft.stops,
        isPrimary,
        relation: isPrimary ? 'primary' : relationTo(draft, primary),
        from,
        to,
        sourcePatternIds: draft.sourcePatternIds,
      }
    })
    .sort(
      (a, b) =>
        RELATION_ORDER[a.relation] - RELATION_ORDER[b.relation] ||
        b.stops.length - a.stops.length ||
        comparePatternIds(a.sourcePatternIds[0] ?? null, b.sourcePatternIds[0] ?? null) ||
        a.id.localeCompare(b.id),
    )
}

/**
 * The current feed can repeat a complete (LineID, PatternID) without its
 * Direction column, even with different StopSeqCount values. That is not
 * a third direction. Prefer a valid explicitly directed representation
 * only when it covers the same physical stops with the same visit counts.
 * Unknown-only patterns, additional stops and loop revisits remain intact.
 */
function preferDirectedPatterns(rows: LineRoutePlatformRow[]): LineRoutePlatformRow[] {
  const byPattern = groupBy(rows, (r) => JSON.stringify([r.wlLineId, r.patternId]))
  const redundant = new Set<LineRoutePlatformRow>()
  const signature = (items: LineRoutePlatformRow[]): string | null => {
    const variant = buildStops(items)
    if (variant.ambiguous) return null

    // Compare logical visits, rather than raw platform rows. Multiple RBLs
    // sharing a station and sort_order are one visit, while the same station
    // at another sort_order remains a separate loop visit. Sorting makes the
    // signature insensitive to the known source-order discrepancy.
    return JSON.stringify(
      variant.stops
        .map((stop) => JSON.stringify([stop.stationId, [...stop.rbls].sort((a, b) => a - b)]))
        .sort(),
    )
  }

  for (const patternRows of byPattern.values()) {
    const first = patternRows[0]!
    // Legacy rows without a source pattern identity cannot be safely matched.
    if (first.wlLineId === null || first.patternId == null || first.patternId === '') continue
    const unknown = patternRows.filter((r) => r.direction.trim() === '')
    if (unknown.length === 0) continue
    const directed = groupBy(
      patternRows.filter((r) => r.direction.trim() !== ''),
      (r) => r.direction,
    )
    const unknownSignature = signature(unknown)
    const covered = [...directed.values()].some(
      (candidates) => unknownSignature !== null && signature(candidates) === unknownSignature,
    )
    if (covered) for (const row of unknown) redundant.add(row)
  }

  return rows.filter((r) => !redundant.has(r))
}

export function buildLineRoute(rows: LineRoutePlatformRow[]): LineRoute {
  const kept = preferDirectedPatterns(rows)
  const directedRows = kept.filter((r) => r.direction.trim() !== '')
  const undirectedRows = kept.filter((r) => r.direction.trim() === '')
  const directed = directedRows.length > 0
  const directionRows = directed ? directedRows : undirectedRows

  const drafted = [...groupBy(directionRows, (r) => r.direction).entries()]
    .sort(([a], [b]) => compareDirectionCodes(a, b))
    .map(([code, rows]) => {
      const drafts = mergeDuplicates(buildDrafts(rows))
      return { code, drafts, ...choosePrimary(drafts) }
    })

  // Mirror plausibility check between exactly two directed directions whose
  // primaries were both chosen by the lowest PatternID.
  const pair = directed && drafted.length === 2 ? drafted : null
  const mirrored =
    pair !== null &&
    pair.every((d) => d.primary !== null && d.byLowestPatternId) &&
    mirrors(pair[0]!.primary!, pair[1]!.primary!)

  const directions = drafted.map(
    ({ code, drafts, primary, byLowestPatternId }): LineRouteDirection => {
      const from = primary?.stops[0]?.name ?? null
      const to = primary?.stops.at(-1)?.name ?? null
      return {
        code,
        label: from !== null && to !== null ? `${from} → ${to}` : null,
        from,
        to,
        directed,
        primaryBasis:
          primary === null
            ? null
            : !byLowestPatternId
              ? 'longest_variant_fallback'
              : mirrored
                ? 'lowest_pattern_id_mirrored'
                : 'lowest_pattern_id_unmirrored',
        variants: finishVariants(drafts, primary),
      }
    },
  )

  const unassignedVariants = directed
    ? finishVariants(mergeDuplicates(buildDrafts(undirectedRows)), null)
    : []

  return { directions, unassignedVariants }
}

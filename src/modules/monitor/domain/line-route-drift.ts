// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * ADR-0038 drift check for static-data updates (diagnostics only).
 *
 * The primary route of a direction is chosen by the lowest PatternID — an
 * empirically observed convention of the Wiener Linien data set, not a
 * documented meaning of PatternID. A future re-generation of the source
 * could renumber patterns and silently change many primaries, and the
 * mirror plausibility check would not notice when another mirrored pattern
 * pair ends up with the lowest ids. This compares the primaries before and
 * after a `fahrwegverlaeufe` import so such a change is visible in the
 * import report. It never corrects anything and never guesses a "better"
 * primary.
 *
 * Uses buildLineRoute itself — no second implementation of the rules.
 *
 * Pure function — no DB access — see line-route-drift.test.ts.
 */

import { buildLineRoute } from './line-route-builder.js'
import type { LineRoutePlatformRow, LineRoutePrimaryBasis } from './line-route-builder.js'

export interface PrimarySummary {
  /** Representative PatternID of the primary variant (null for legacy rows). */
  patternId: string | null
  fromStationId: number | null
  toStationId: number | null
  from: string | null
  to: string | null
  basis: LineRoutePrimaryBasis | null
}

/** `line name` → `direction code` → primary. */
export type PrimarySummaries = Map<string, Map<string, PrimarySummary>>

export function summarizePrimaries(
  rowsByLine: Map<string, LineRoutePlatformRow[]>,
): PrimarySummaries {
  const summaries: PrimarySummaries = new Map()
  for (const [line, rows] of rowsByLine) {
    const byDirection = new Map<string, PrimarySummary>()
    for (const direction of buildLineRoute(rows).directions) {
      if (!direction.directed) continue
      const primary = direction.variants.find((v) => v.isPrimary)
      byDirection.set(direction.code, {
        patternId: primary?.sourcePatternIds[0] ?? null,
        fromStationId: primary?.stops[0]?.stationId ?? null,
        toStationId: primary?.stops.at(-1)?.stationId ?? null,
        from: direction.from,
        to: direction.to,
        basis: direction.primaryBasis,
      })
    }
    summaries.set(line, byDirection)
  }
  return summaries
}

export interface PrimaryDriftExample {
  line: string
  direction: string
  before: string
  after: string
}

export interface PrimaryDrift {
  directionsCompared: number
  /** The primary's end points changed. */
  endpointsChanged: number
  /** Same end points, but another PatternID — a hint at renumbering of otherwise plausible data. */
  patternPairChanged: number
  mirroredToUnmirrored: number
  unmirroredToMirrored: number
  linesAdded: number
  linesRemoved: number
  /** Names of added/removed lines, sorted, at most 20 each (for the import report). */
  addedLines: string[]
  removedLines: string[]
  /** Directed directions that disappeared from a line that still exists. */
  directionsRemoved: number
  /** At most 20, for the log/import report. */
  examples: PrimaryDriftExample[]
}

export const DRIFT_WARN_RATIO = 0.1
export const DRIFT_WARN_UNMIRRORED = 3
/**
 * Any line that disappears from the visible routes is worth a look: the
 * deletion guard only stops large drops, a few lost lines stay below it.
 * New lines are normal and never warn on their own.
 */
export const DRIFT_WARN_LINES_REMOVED = 1
const MAX_EXAMPLES = 20
const MAX_LINE_NAMES = 20

const byLineName = (a: string, b: string): number => a.localeCompare(b, 'de', { numeric: true })

function describe(summary: PrimarySummary): string {
  return `${summary.from ?? '?'} → ${summary.to ?? '?'} (PatternID ${summary.patternId ?? '—'}, ${summary.basis ?? 'none'})`
}

export function diffPrimaries(before: PrimarySummaries, after: PrimarySummaries): PrimaryDrift {
  const added = [...after.keys()].filter((line) => !before.has(line)).sort(byLineName)
  const removed = [...before.keys()].filter((line) => !after.has(line)).sort(byLineName)
  const drift: PrimaryDrift = {
    directionsCompared: 0,
    endpointsChanged: 0,
    patternPairChanged: 0,
    mirroredToUnmirrored: 0,
    unmirroredToMirrored: 0,
    linesAdded: added.length,
    linesRemoved: removed.length,
    addedLines: added.slice(0, MAX_LINE_NAMES),
    removedLines: removed.slice(0, MAX_LINE_NAMES),
    directionsRemoved: 0,
    examples: [],
  }

  for (const [line, beforeDirections] of before) {
    const afterDirections = after.get(line)
    if (!afterDirections) continue
    for (const [code, previous] of beforeDirections) {
      const current = afterDirections.get(code)
      if (!current) {
        drift.directionsRemoved++
        if (drift.examples.length < MAX_EXAMPLES) {
          drift.examples.push({
            line,
            direction: code,
            before: describe(previous),
            after: 'entfallen',
          })
        }
        continue
      }
      drift.directionsCompared++

      const endpointsChanged =
        previous.fromStationId !== current.fromStationId ||
        previous.toStationId !== current.toStationId
      if (endpointsChanged) drift.endpointsChanged++
      else if (previous.patternId !== current.patternId) drift.patternPairChanged++

      if (
        previous.basis === 'lowest_pattern_id_mirrored' &&
        current.basis === 'lowest_pattern_id_unmirrored'
      ) {
        drift.mirroredToUnmirrored++
      }
      if (
        previous.basis === 'lowest_pattern_id_unmirrored' &&
        current.basis === 'lowest_pattern_id_mirrored'
      ) {
        drift.unmirroredToMirrored++
      }

      const changed =
        endpointsChanged ||
        previous.patternId !== current.patternId ||
        previous.basis !== current.basis
      if (changed && drift.examples.length < MAX_EXAMPLES) {
        drift.examples.push({
          line,
          direction: code,
          before: describe(previous),
          after: describe(current),
        })
      }
    }
  }
  return drift
}

/** A change large enough to deserve a warning in the import report. */
export function isDriftSuspicious(drift: PrimaryDrift): boolean {
  if (drift.linesRemoved >= DRIFT_WARN_LINES_REMOVED) return true
  if (drift.directionsRemoved > 0) return true
  if (drift.mirroredToUnmirrored >= DRIFT_WARN_UNMIRRORED) return true
  if (drift.directionsCompared === 0) return false
  return (
    (drift.endpointsChanged + drift.patternPairChanged) / drift.directionsCompared >
    DRIFT_WARN_RATIO
  )
}

export function formatDriftMessage(drift: PrimaryDrift): string {
  const examples = drift.examples
    .slice(0, 5)
    .map((e) => `${e.line}/${e.direction}: ${e.before} ⇒ ${e.after}`)
    .join('; ')
  const names = (list: string[], total: number) =>
    total === 0 ? '' : ` (${list.join(', ')}${total > list.length ? ', …' : ''})`
  return (
    `Linienverlauf-Drift (ADR-0038): ${drift.endpointsChanged} Primary-Endpunkte und ` +
    `${drift.patternPairChanged} PatternID-Paare bei gleichen Endpunkten geändert, ` +
    `${drift.mirroredToUnmirrored} Wechsel auf unmirrored, von ${drift.directionsCompared} Richtungen; ` +
    `${drift.directionsRemoved} Richtungen entfallen; ` +
    `Linien entfallen: ${drift.linesRemoved}${names(drift.removedLines, drift.linesRemoved)}, ` +
    `neu: ${drift.linesAdded}${names(drift.addedLines, drift.linesAdded)}. ` +
    `Nichts wurde automatisch korrigiert — Fixtures/Primary-Konvention prüfen. Beispiele: ${examples || '—'}`
  )
}

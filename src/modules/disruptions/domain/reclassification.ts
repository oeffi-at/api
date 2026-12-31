// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { CLASSIFIER_VERSION, classifyDisruptionKind } from './kind-classifier.js'
import { classifyStopChange } from './stop-change-classifier.js'
import type { DisruptionKind } from '../../../platform/database/types.js'

/**
 * Re-runs the import-time classification rules (classifyDisruptionKind /
 * classifyStopChange) against already-persisted disruptions whose
 * `classifier_version` predates the current one — the reclassification job
 * ADR-0003 described but deliberately deferred building until "the first
 * rule change" actually happened (see ADR-0016, which widened
 * classifyStopChange's action pattern to cover stop *renamings*).
 *
 * Pure, DB-independent planner — see reclassification.test.ts. The write
 * side (cli/reclassify-disruptions.ts) selects stale rows, calls this, and
 * applies every outcome, bumping `classifier_version` to `targetVersion`
 * even for rows whose `kind`/`isStopChange` come out unchanged — otherwise
 * those rows would be re-examined by every future run forever instead of
 * being marked "already checked against this rule set".
 *
 * Deliberately calls the *same* classifyDisruptionKind/classifyStopChange
 * functions the live importer and the legacy-migration mapper use (see
 * normalizer.ts / legacy-migration/map-disruption.ts) — one rule source,
 * not a second copy that could drift.
 */

export interface ReclassificationCandidate {
  id: number
  publicId: string
  categoryId: number
  title: string
  /** Unix seconds, or null — same input classifyDisruptionKind takes at import time. */
  resumeTimeSeconds: number | null
  kind: DisruptionKind
  isStopChange: boolean
  classifierVersion: number
}

export interface ReclassificationOutcome {
  id: number
  publicId: string
  from: { kind: DisruptionKind; isStopChange: boolean; classifierVersion: number }
  to: { kind: DisruptionKind; isStopChange: boolean }
  /** True only if kind or isStopChange actually differs — the CLI logs these as transitions. */
  changed: boolean
}

/**
 * @param candidates rows with `classifierVersion < targetVersion` (the
 *        caller does the version filtering as part of its DB query — see
 *        cli/reclassify-disruptions.ts — so this stays a pure function
 *        over exactly the rows in scope).
 */
export function planReclassification(
  candidates: ReclassificationCandidate[],
  targetVersion: number = CLASSIFIER_VERSION,
): ReclassificationOutcome[] {
  return candidates
    .filter((candidate) => candidate.classifierVersion < targetVersion)
    .map((candidate) => {
      const kind = classifyDisruptionKind(
        candidate.categoryId,
        candidate.title,
        candidate.resumeTimeSeconds,
      )
      const isStopChange = classifyStopChange(candidate.title)

      return {
        id: candidate.id,
        publicId: candidate.publicId,
        from: {
          kind: candidate.kind,
          isStopChange: candidate.isStopChange,
          classifierVersion: candidate.classifierVersion,
        },
        to: { kind, isStopChange },
        changed: kind !== candidate.kind || isStopChange !== candidate.isStopChange,
      }
    })
}

/** Number of outcomes whose kind/isStopChange actually differs from the stored value. */
export function countChanged(outcomes: ReclassificationOutcome[]): number {
  return outcomes.filter((outcome) => outcome.changed).length
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { TranslationFormat } from '../provider.js'

/**
 * Decides what one translation run may send, before anything is sent
 * (ADR-0034's hard character budget). Pure, see budget-planner.test.ts.
 *
 * Units are taken strictly in priority order. A unit is all-or-nothing —
 * a current disruption is translated as title + body together, since the
 * API only ever shows a complete pair — and items already planned for an
 * earlier unit (the same text, i.e. the same key) cost nothing again: that
 * is the global dedup. The first unit that no longer fits ends the plan,
 * so a lower-priority unit can never jump ahead of a higher-priority one;
 * everything left stays eligible for a later run.
 *
 * A unit containing an item that could never fit into any run
 * (`maxItemChars`) is skipped instead of stopping the plan, since it would
 * otherwise block the whole queue forever.
 */

export interface PlanItem {
  /** Cache identity within one run — `${format}:${sourceHash}`. */
  key: string
  format: TranslationFormat
  /** Exactly what is sent to the provider. */
  text: string
}

export interface PlanUnit<U> {
  unit: U
  /** Only the items still missing from the cache. */
  items: PlanItem[]
}

export interface BudgetLimits {
  /** Characters this run may still send (already reduced by the daily remainder). */
  budgetChars: number
  /** Largest single item any run could ever send. */
  maxItemChars: number
  maxInputsPerRequest: number
  maxCharsPerRequest: number
}

export interface PlanBatch {
  format: TranslationFormat
  items: PlanItem[]
  chars: number
}

export interface BudgetPlan<U> {
  plannedUnits: U[]
  items: PlanItem[]
  batches: PlanBatch[]
  charsPlanned: number
  /** Units left for a later run because the budget ran out. */
  deferredUnits: number
  skippedOversize: U[]
  stoppedByBudget: boolean
}

/** Characters as counted against the budget — UTF-16 length, never less than the code-point count a provider bills. */
export function countChars(text: string): number {
  return text.length
}

export function planTranslationBudget<U>(
  units: PlanUnit<U>[],
  limits: BudgetLimits,
): BudgetPlan<U> {
  const planned = new Map<string, PlanItem>()
  const plannedUnits: U[] = []
  const skippedOversize: U[] = []
  let charsPlanned = 0
  let stoppedAt = -1

  for (let i = 0; i < units.length; i++) {
    const current = units[i]!
    const newItems: PlanItem[] = []
    let newChars = 0
    let oversize = false
    for (const item of current.items) {
      if (planned.has(item.key) || newItems.some((other) => other.key === item.key)) {
        continue
      }
      const chars = countChars(item.text)
      if (chars > limits.maxItemChars || chars > limits.maxCharsPerRequest) {
        oversize = true
        break
      }
      newItems.push(item)
      newChars += chars
    }
    if (oversize) {
      skippedOversize.push(current.unit)
      continue
    }
    if (charsPlanned + newChars > limits.budgetChars) {
      stoppedAt = i
      break
    }
    for (const item of newItems) {
      planned.set(item.key, item)
    }
    charsPlanned += newChars
    plannedUnits.push(current.unit)
  }

  const items = [...planned.values()]
  return {
    plannedUnits,
    items,
    batches: buildBatches(items, limits),
    charsPlanned,
    deferredUnits: stoppedAt === -1 ? 0 : units.length - stoppedAt,
    skippedOversize,
    stoppedByBudget: stoppedAt !== -1,
  }
}

function buildBatches(items: PlanItem[], limits: BudgetLimits): PlanBatch[] {
  const batches: PlanBatch[] = []
  for (const format of ['text', 'html'] as const) {
    let batch: PlanBatch | null = null
    for (const item of items.filter((candidate) => candidate.format === format)) {
      const chars = countChars(item.text)
      if (
        !batch ||
        batch.items.length >= limits.maxInputsPerRequest ||
        batch.chars + chars > limits.maxCharsPerRequest
      ) {
        batch = { format, items: [], chars: 0 }
        batches.push(batch)
      }
      batch.items.push(item)
      batch.chars += chars
    }
  }
  return batches
}

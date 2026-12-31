// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { planTranslationBudget } from './budget-planner.js'
import type { BudgetLimits, PlanItem, PlanUnit } from './budget-planner.js'

function item(key: string, text: string, format: 'text' | 'html' = 'text'): PlanItem {
  return { key: `${format}:${key}`, format, text }
}

const LIMITS: BudgetLimits = {
  budgetChars: 100,
  maxItemChars: 100,
  maxInputsPerRequest: 25,
  maxCharsPerRequest: 10_000,
}

describe('planTranslationBudget', () => {
  it('never plans more characters than the budget', () => {
    const units: PlanUnit<string>[] = [
      { unit: 'a', items: [item('a', 'x'.repeat(60))] },
      { unit: 'b', items: [item('b', 'x'.repeat(30))] },
      { unit: 'c', items: [item('c', 'x'.repeat(30))] },
    ]
    const plan = planTranslationBudget(units, LIMITS)

    expect(plan.plannedUnits).toEqual(['a', 'b'])
    expect(plan.charsPlanned).toBe(90)
    expect(plan.stoppedByBudget).toBe(true)
    expect(plan.deferredUnits).toBe(1)
  })

  it('keeps strict priority: a smaller later unit does not jump ahead', () => {
    const units: PlanUnit<string>[] = [
      { unit: 'big', items: [item('big', 'x'.repeat(90))] },
      { unit: 'next', items: [item('next', 'x'.repeat(20))] },
      { unit: 'tiny', items: [item('tiny', 'x')] },
    ]
    const plan = planTranslationBudget(units, LIMITS)
    expect(plan.plannedUnits).toEqual(['big'])
    expect(plan.deferredUnits).toBe(2)
  })

  it('treats a unit as all-or-nothing (title and body together)', () => {
    const units: PlanUnit<string>[] = [
      { unit: 'first', items: [item('t1', 'x'.repeat(50))] },
      {
        unit: 'pair',
        items: [item('t2', 'x'.repeat(20)), item('h2', 'x'.repeat(40), 'html')],
      },
    ]
    const plan = planTranslationBudget(units, LIMITS)
    expect(plan.plannedUnits).toEqual(['first'])
    expect(plan.items.map((i) => i.key)).toEqual(['text:t1'])
  })

  it('deduplicates identical texts globally — the second unit costs nothing', () => {
    const shared = item('same', 'Verspätungen')
    const units: PlanUnit<string>[] = Array.from({ length: 100 }, (_, i) => ({
      unit: `u${i}`,
      items: [shared],
    }))
    const plan = planTranslationBudget(units, LIMITS)
    expect(plan.plannedUnits).toHaveLength(100)
    expect(plan.items).toHaveLength(1)
    expect(plan.charsPlanned).toBe('Verspätungen'.length)
  })

  it('skips a unit that could never fit into any run instead of blocking the queue', () => {
    const units: PlanUnit<string>[] = [
      { unit: 'huge', items: [item('huge', 'x'.repeat(500))] },
      { unit: 'ok', items: [item('ok', 'x'.repeat(10))] },
    ]
    const plan = planTranslationBudget(units, LIMITS)
    expect(plan.skippedOversize).toEqual(['huge'])
    expect(plan.plannedUnits).toEqual(['ok'])
  })

  it('plans nothing with a zero budget (exhausted daily budget)', () => {
    const plan = planTranslationBudget([{ unit: 'a', items: [item('a', 'x')] }], {
      ...LIMITS,
      budgetChars: 0,
    })
    expect(plan.items).toEqual([])
    expect(plan.batches).toEqual([])
    expect(plan.stoppedByBudget).toBe(true)
  })

  it('splits batches by format, input count and characters per request', () => {
    const units: PlanUnit<string>[] = [
      ...Array.from({ length: 5 }, (_, i) => ({ unit: `t${i}`, items: [item(`t${i}`, 'abcd')] })),
      { unit: 'h', items: [item('h', 'abcd', 'html')] },
    ]
    const plan = planTranslationBudget(units, {
      budgetChars: 1_000,
      maxItemChars: 1_000,
      maxInputsPerRequest: 2,
      maxCharsPerRequest: 1_000,
    })
    expect(plan.batches.map((b) => [b.format, b.items.length])).toEqual([
      ['text', 2],
      ['text', 2],
      ['text', 1],
      ['html', 1],
    ])

    const byChars = planTranslationBudget(units.slice(0, 3), {
      budgetChars: 1_000,
      maxItemChars: 1_000,
      maxInputsPerRequest: 25,
      maxCharsPerRequest: 8,
    })
    expect(byChars.batches.map((b) => b.chars)).toEqual([8, 4])
  })
})

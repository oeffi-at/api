// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { percentile, summarizeLatencies } from './loadtest-percentiles.js'

describe('percentile', () => {
  it('returns 0 for an empty array', () => {
    expect(percentile([], 50)).toBe(0)
  })

  it('returns the single value for a one-element array at any percentile', () => {
    expect(percentile([42], 50)).toBe(42)
    expect(percentile([42], 99)).toBe(42)
  })

  it('picks the expected rank for a sorted array', () => {
    const sorted = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]
    expect(percentile(sorted, 50)).toBe(50)
    expect(percentile(sorted, 90)).toBe(90)
    expect(percentile(sorted, 100)).toBe(100)
  })
})

describe('summarizeLatencies', () => {
  it('sorts unsorted input before computing percentiles', () => {
    const summary = summarizeLatencies([50, 10, 30, 20, 40])
    expect(summary.count).toBe(5)
    expect(summary.max).toBe(50)
    expect(summary.p50).toBe(30)
  })

  it('handles an empty array without throwing', () => {
    expect(summarizeLatencies([])).toEqual({ count: 0, p50: 0, p95: 0, p99: 0, max: 0 })
  })
})

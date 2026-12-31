// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Nearest-rank percentile — sufficient for a rough load-test summary, no
 * need for interpolation. Used by jobs/loadtest.ts.
 */
export function percentile(sortedLatenciesMs: number[], p: number): number {
  if (sortedLatenciesMs.length === 0) return 0
  const index = Math.min(
    sortedLatenciesMs.length - 1,
    Math.ceil((p / 100) * sortedLatenciesMs.length) - 1,
  )
  return sortedLatenciesMs[Math.max(0, index)]!
}

export interface LatencySummary {
  count: number
  p50: number
  p95: number
  p99: number
  max: number
}

export function summarizeLatencies(latenciesMs: number[]): LatencySummary {
  const sorted = [...latenciesMs].sort((a, b) => a - b)
  return {
    count: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.length > 0 ? sorted[sorted.length - 1]! : 0,
  }
}

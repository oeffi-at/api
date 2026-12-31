// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { summarizeLatencies } from './loadtest-percentiles.js'
import type { LatencySummary } from './loadtest-percentiles.js'

/**
 * Orchestration for `pnpm loadtest` — separated from the CLI entrypoint
 * (jobs/loadtest.ts) for testability, same split as
 * jobs/refresh-weather.ts vs jobs/fetch-weather.ts (every job's `main()`
 * runs unconditionally at module scope with no `import.meta.url` guard —
 * importing the CLI file directly, as a test would, executes it).
 *
 * A rough client-observed latency probe against a running instance, not a
 * real load-testing framework (no new dependency — plain fetch in
 * concurrent batches). Any number this
 * produces against a local instance is a smoke-test baseline only,
 * not production-representative (single dev machine, no
 * concurrent production traffic alongside it). Memory ("Speichertest")
 * genuinely needs to be observed server-side (e.g. with `ps`) during a real run — this script only measures what a client
 * can see (latency), it cannot itself observe the server process's memory.
 */

const TARGET_PATHS = ['/v1/disruptions?status=active&per_page=100', '/v1/map'] as const

export interface LoadtestOptions {
  baseUrl: string
  concurrency: number
  requestsPerPath: number
  fetchFn?: typeof fetch
}

export async function runLoadtest(
  options: LoadtestOptions,
): Promise<Record<string, LatencySummary>> {
  const { baseUrl, concurrency, requestsPerPath, fetchFn = fetch } = options
  const results: Record<string, LatencySummary> = {}

  for (const path of TARGET_PATHS) {
    const latencies: number[] = []
    let remaining = requestsPerPath

    while (remaining > 0) {
      const batchSize = Math.min(concurrency, remaining)
      const batch = await Promise.all(
        Array.from({ length: batchSize }, async () => {
          const start = performance.now()
          const res = await fetchFn(`${baseUrl}${path}`)
          await res.arrayBuffer() // consume the body so it counts toward real latency, not just headers
          return performance.now() - start
        }),
      )
      latencies.push(...batch)
      remaining -= batchSize
    }

    results[path] = summarizeLatencies(latencies)
  }

  return results
}

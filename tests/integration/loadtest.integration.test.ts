// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { runLoadtest } from '../../src/jobs/run-loadtest.js'

/** Proves the fetch/batch/summarize pipeline works without a live server — real latency numbers only ever come from an actual run. */
describe('runLoadtest', () => {
  it('issues requestsPerPath requests to each target path and summarizes latencies', async () => {
    const calls: string[] = []
    const fetchFn = (async (input: Parameters<typeof fetch>[0]) => {
      calls.push(String(input))
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    const results = await runLoadtest({
      baseUrl: 'https://example.test',
      concurrency: 3,
      requestsPerPath: 7,
      fetchFn,
    })

    expect(Object.keys(results)).toEqual(['/v1/disruptions?status=active&per_page=100', '/v1/map'])
    expect(results['/v1/map']!.count).toBe(7)
    expect(calls.filter((u) => u.endsWith('/v1/map'))).toHaveLength(7)
    expect(calls.filter((u) => u.includes('/v1/disruptions'))).toHaveLength(7)
  })
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { loadConfig } from '../platform/config/env.js'
import { createLogger } from '../platform/logging/logger.js'
import { runLoadtest } from './run-loadtest.js'

/**
 * `pnpm loadtest` — client-side latency probe. See run-loadtest.ts for the
 * orchestration/caveats.
 */

function parseIntArg(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isNaN(parsed) ? fallback : parsed
}

async function main(): Promise<void> {
  const config = loadConfig()
  const logger = createLogger(config)

  const baseUrl = config.NEW_API_BASE
  if (!baseUrl) {
    logger.error('NEW_API_BASE must be set — see .env.example')
    process.exitCode = 1
    return
  }

  const concurrency = parseIntArg('LOADTEST_CONCURRENCY', 10)
  const requestsPerPath = parseIntArg('LOADTEST_REQUESTS', 100)

  logger.info({ baseUrl, concurrency, requestsPerPath }, 'starting loadtest')
  const results = await runLoadtest({ baseUrl, concurrency, requestsPerPath })
  console.log(JSON.stringify(results, null, 2))
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

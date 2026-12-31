// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { loadConfig } from '../platform/config/env.js'
import { createLogger } from '../platform/logging/logger.js'
import { runCompareWithLegacy } from './run-compare-with-legacy.js'

/**
 * `pnpm compare:legacy` — compares the legacy and v1 lists. Read-only against both APIs, no DB
 * access needed. See modules/migration-compare/README.md for how this is
 * meant to be run during a real parallel-run window — requires `LEGACY_API_BASE`
 * and `NEW_API_BASE` to be set to real, reachable deployments; neither
 * exists locally, so this has never been run against real data,
 * only against synthetic fixtures/canned responses (see this job's own
 * unit/integration tests).
 */
async function main(): Promise<void> {
  const config = loadConfig()
  const logger = createLogger(config)

  if (!config.LEGACY_API_BASE || !config.NEW_API_BASE) {
    logger.error(
      { hasLegacyBase: !!config.LEGACY_API_BASE, hasNewBase: !!config.NEW_API_BASE },
      'LEGACY_API_BASE and NEW_API_BASE must both be set — see .env.example',
    )
    process.exitCode = 1
    return
  }

  const report = await runCompareWithLegacy({
    legacyBase: config.LEGACY_API_BASE,
    v1Base: config.NEW_API_BASE,
    logger,
  })

  console.log(JSON.stringify(report, null, 2))

  if (
    report.fieldDiffs.length > 0 ||
    report.unmatchedLegacyCount > 0 ||
    report.unmatchedV1Count > 0
  ) {
    process.exitCode = 1
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

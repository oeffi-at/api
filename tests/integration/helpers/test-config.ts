// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { loadConfig } from '../../../src/platform/config/env.js'
import type { Config } from '../../../src/platform/config/env.js'

/**
 * Reads DB_* from the real environment (set by GitHub Actions' postgres
 * service container in CI, or by .env locally via --env-file-if-exists,
 * see package.json's test:integration script) — never hardcodes
 * credentials, so CI and local docker-compose.yml stay the single source
 * of truth for what's actually running.
 */
export function loadTestConfig(): Config {
  return loadConfig(process.env)
}

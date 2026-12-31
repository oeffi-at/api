// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { defineConfig } from 'vitest/config'

// The integration tests TRUNCATE whole tables. Locally they must therefore
// never run against the database the app itself uses: DB_* for the tests
// come from `.env.test`, loaded first so its values win (process.loadEnvFile
// never overwrites a variable that is already set); `.env` only fills in
// what `.env.test` leaves out (API keys, feed URLs, ...). In CI, GitHub
// Actions sets DB_* directly as real env vars (`CI=true`) and neither file
// exists.
let hasTestEnv = true
try {
  process.loadEnvFile('.env.test')
} catch {
  hasTestEnv = false
}
try {
  process.loadEnvFile('.env')
} catch {
  // no .env file present — fall through to real environment variables
}

if (!hasTestEnv && process.env.CI !== 'true') {
  throw new Error(
    'Integration tests need a .env.test with DB_* of a disposable test database ' +
      '(see .env.test.example) — they truncate tables and would otherwise wipe the ' +
      'database configured in .env.',
  )
}

export default defineConfig({
  test: {
    include: ['tests/integration/**/*.integration.test.ts'],
    // Integration tests share one Postgres instance/schema — avoid
    // concurrent runs stepping on each other (migrations, connection limits
    // on a small pool).
    fileParallelism: false,
  },
})

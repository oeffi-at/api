// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createRoute, z } from '@hono/zod-openapi'
import { sql } from 'kysely'
import type { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'

// Node 24 native JSON import attribute — avoids an extra dependency just to
// read the package version.
import pkg from '../../../package.json' with { type: 'json' }
import type { DB } from '../../platform/database/types.js'

const DB_CHECK_TIMEOUT_MS = 2000

/**
 * Response shape fixed in Phase 0 and kept as-is
 * here: {status,time,version}. "down" is a valid, documented health-check
 * outcome, not a thrown AppError — this endpoint never uses the generic
 * error envelope from platform/errors (see envelope.ts for why).
 * "degraded" is never returned in Phase 1: it depends on Phase 2's
 * source-health module, which this dependency-light endpoint deliberately
 * does not import.
 */
const healthResponseSchema = z.object({
  status: z.enum(['ok', 'degraded', 'down']).openapi({ example: 'ok' }),
  time: z.string().openapi({ example: '2026-08-16T12:00:00.000Z' }),
  version: z.string().openapi({ example: '0.1.0' }),
})

const healthRoute = createRoute({
  method: 'get',
  path: '/v1/health',
  summary: 'Liveness/readiness check for process supervision.',
  responses: {
    200: {
      description: 'Service is healthy.',
      content: { 'application/json': { schema: healthResponseSchema } },
    },
    503: {
      description: 'Database is not reachable.',
      content: { 'application/json': { schema: healthResponseSchema } },
    },
  },
})

async function checkDb(db: Kysely<DB>): Promise<boolean> {
  try {
    await Promise.race([
      sql`select 1`.execute(db),
      new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error('health check timed out')), DB_CHECK_TIMEOUT_MS)
      }),
    ])
    return true
  } catch {
    return false
  }
}

export function registerHealthRoute(router: OpenAPIHono, db: Kysely<DB>): void {
  router.openapi(healthRoute, async (c) => {
    const time = new Date().toISOString()
    const version = pkg.version

    const isUp = await checkDb(db)
    if (isUp) {
      return c.json({ status: 'ok', time, version }, 200)
    }
    return c.json({ status: 'down', time, version }, 503)
  })
}

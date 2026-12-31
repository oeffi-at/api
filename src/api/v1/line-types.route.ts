// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createRoute, z } from '@hono/zod-openapi'
import type { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'

import { listModes } from '../../modules/lines/lines-repository.js'
import type { ModeRow } from '../../modules/lines/lines-repository.js'
import { CACHE_NAMESPACES } from '../../platform/cache/cache-key.js'
import { cachedJson } from '../../platform/cache/cached.js'
import type { RouteCache } from '../../platform/cache/cache-ttls.js'
import type { DB } from '../../platform/database/types.js'

/**
 * GET /v1/line-types — Verkehrsmittel (Mode), named "line-types" for
 * frontend continuity. `wl_name` (the internal
 * auto-classification regex, see modules/lines/mode-classifier.ts) is
 * deliberately excluded from the public shape — an internal
 * implementation detail, never part of the API contract.
 */

const lineTypeSchema = z
  .object({
    id: z.number().int(),
    slug: z.string(),
    name_de: z.string(),
    color: z.string().nullable(),
    sort_order: z.number(),
  })
  .openapi('LineType')

const responseSchema = z.object({ data: z.array(lineTypeSchema) })

function toPublicLineType(item: ModeRow) {
  return {
    id: item.id,
    slug: item.slug,
    name_de: item.labelDe,
    color: item.colorDefault,
    sort_order: item.sortOrder,
  }
}

const listRoute = createRoute({
  method: 'get',
  path: '/v1/line-types',
  summary: 'List transit modes (Verkehrsmittel).',
  responses: {
    200: {
      description: 'Line types (modes).',
      content: { 'application/json': { schema: responseSchema } },
    },
  },
})

export function registerLineTypesRoute(
  router: OpenAPIHono,
  db: Kysely<DB>,
  cache: RouteCache,
): void {
  router.openapi(listRoute, async (c) => {
    const body = await cachedJson(
      cache.client,
      {
        namespace: CACHE_NAMESPACES.reference,
        key: 'line-types',
        ttlSeconds: cache.ttls.referenceSeconds,
        maxValueBytes: cache.ttls.maxValueBytes,
      },
      async () => {
        const items = await listModes(db)
        return { data: items.map(toPublicLineType) }
      },
    )
    return c.json(body, 200)
  })
}

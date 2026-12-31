// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createRoute, z } from '@hono/zod-openapi'
import type { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'

import { listOperators } from '../../modules/operators/operators-repository.js'
import type { OperatorRow } from '../../modules/operators/operators-repository.js'
import { CACHE_NAMESPACES } from '../../platform/cache/cache-key.js'
import { cachedJson } from '../../platform/cache/cached.js'
import type { RouteCache } from '../../platform/cache/cache-ttls.js'
import type { DB } from '../../platform/database/types.js'

/**
 * GET /v1/operators — new, no legacy equivalent: the canonical model requires Operator as an independent concept
 * from Provider, so this endpoint exists purely to expose it.
 */

const operatorSchema = z
  .object({
    id: z.number().int(),
    slug: z.string(),
    name: z.string(),
    provider_id: z.string(),
    active: z.boolean(),
  })
  .openapi('Operator')

const responseSchema = z.object({ data: z.array(operatorSchema) })

function toPublicOperator(item: OperatorRow) {
  return {
    id: item.id,
    slug: item.slug,
    name: item.name,
    provider_id: item.providerId,
    active: item.active,
  }
}

const listRoute = createRoute({
  method: 'get',
  path: '/v1/operators',
  summary: 'List transit operators.',
  responses: {
    200: {
      description: 'Operators.',
      content: { 'application/json': { schema: responseSchema } },
    },
  },
})

export function registerOperatorsRoute(
  router: OpenAPIHono,
  db: Kysely<DB>,
  cache: RouteCache,
): void {
  router.openapi(listRoute, async (c) => {
    const body = await cachedJson(
      cache.client,
      {
        namespace: CACHE_NAMESPACES.reference,
        key: 'operators',
        ttlSeconds: cache.ttls.referenceSeconds,
        maxValueBytes: cache.ttls.maxValueBytes,
      },
      async () => {
        const items = await listOperators(db)
        return { data: items.map(toPublicOperator) }
      },
    )
    return c.json(body, 200)
  })
}

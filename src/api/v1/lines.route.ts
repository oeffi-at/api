// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createRoute, z } from '@hono/zod-openapi'
import type { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'

import { listLines } from '../../modules/lines/lines-repository.js'
import type { LineRow } from '../../modules/lines/lines-repository.js'
import { CACHE_NAMESPACES, hashQuery } from '../../platform/cache/cache-key.js'
import { cachedJson } from '../../platform/cache/cached.js'
import type { RouteCache } from '../../platform/cache/cache-ttls.js'
import type { DB } from '../../platform/database/types.js'
import { notModified, weakJsonEtag } from '../../platform/http/etag.js'
import { errorEnvelopeSchema } from './dto.js'

const operatorRefSchema = z.object({ id: z.number().int(), slug: z.string(), name: z.string() })
const modeRefSchema = z.object({
  id: z.number().int(),
  slug: z.string(),
  label: z.string(),
  color_default: z.string().nullable(),
})

export const lineSchema = z
  .object({
    id: z.number().int(),
    name: z.string(),
    operator: operatorRefSchema,
    mode: modeRefSchema.nullable(),
    color: z.string().nullable(),
    has_route: z.boolean().openapi({
      description:
        'Whether GET /v1/monitor/lines/{line}/route has a stop sequence for this line. `false` for lines that only exist as a disruption filter (e.g. S-Bahn): link to a line page only when `true`.',
    }),
  })
  .openapi('Line')

const responseSchema = z.object({ data: z.array(lineSchema) })

export function toPublicLine(item: LineRow) {
  return {
    id: item.id,
    name: item.name,
    operator: item.operator,
    mode: item.mode
      ? {
          id: item.mode.id,
          slug: item.mode.slug,
          label: item.mode.label,
          color_default: item.mode.colorDefault,
        }
      : null,
    color: item.color,
    has_route: item.hasRoute,
  }
}

const listRoute = createRoute({
  method: 'get',
  path: '/v1/lines',
  summary: 'List lines, optionally filtered by operator/mode.',
  request: {
    query: z.object({
      operator: z.string().optional(),
      mode: z.string().optional(),
      deleted: z.coerce.boolean().optional().default(false),
    }),
  },
  responses: {
    200: {
      description: 'Lines.',
      content: { 'application/json': { schema: responseSchema } },
    },
    304: {
      description:
        "Not modified — matches the request's If-None-Match (weak `ETag` over the response, ADR-0051).",
    },
    400: {
      description: 'Invalid query parameters.',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
  },
})

export function registerLinesRoute(router: OpenAPIHono, db: Kysely<DB>, cache: RouteCache): void {
  router.openapi(listRoute, async (c) => {
    const query = c.req.valid('query')
    const body = await cachedJson(
      cache.client,
      {
        namespace: CACHE_NAMESPACES.reference,
        // v2: responses carry `has_route`.
        key: `lines:v2:${hashQuery(query)}`,
        ttlSeconds: cache.ttls.referenceSeconds,
        maxValueBytes: cache.ttls.maxValueBytes,
      },
      async () => {
        const items = await listLines(db, {
          operatorSlug: query.operator,
          modeSlug: query.mode,
          includeDeleted: query.deleted,
        })
        return { data: items.map(toPublicLine) }
      },
    )
    const unchanged = notModified(c, weakJsonEtag(body))
    if (unchanged) return unchanged
    return c.json(body, 200)
  })
}

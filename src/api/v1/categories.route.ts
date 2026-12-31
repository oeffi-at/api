// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createRoute, z } from '@hono/zod-openapi'
import type { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'

import { listCategories } from '../../modules/disruptions/categories-repository.js'
import { categoryTitleEn } from '../../modules/disruptions/domain/category-title-en.js'
import type { CategoryListItem } from '../../modules/disruptions/categories-repository.js'
import { CACHE_NAMESPACES, hashQuery } from '../../platform/cache/cache-key.js'
import { cachedJson } from '../../platform/cache/cached.js'
import type { RouteCache } from '../../platform/cache/cache-ttls.js'
import type { DB } from '../../platform/database/types.js'
import { errorEnvelopeSchema } from './dto.js'

const categorySchema = z
  .object({
    id: z.number().int(),
    group_id: z.number().int().nullable(),
    group_name: z.string().nullable(),
    name: z.string(),
    title: z.string(),
    title_en: z.string().nullable().openapi({
      description:
        'Curated English display title (ADR-0039), not machine-translated. null when none is maintained; show `title` then.',
    }),
    short_name: z.string().nullable(),
    is_news: z.boolean(),
  })
  .openapi('Category')

const responseSchema = z.object({ data: z.array(categorySchema) })

function toPublicCategory(item: CategoryListItem) {
  return {
    id: item.id,
    group_id: item.groupId,
    group_name: item.groupName,
    name: item.name,
    title: item.title,
    title_en: categoryTitleEn(item.id, item.title),
    short_name: item.shortName,
    is_news: item.isNews,
  }
}

const listRoute = createRoute({
  method: 'get',
  path: '/v1/categories',
  summary: 'List disruption categories, optionally filtered by group.',
  request: { query: z.object({ group: z.coerce.number().int().optional() }) },
  responses: {
    200: {
      description: 'Categories.',
      content: { 'application/json': { schema: responseSchema } },
    },
    400: {
      description: 'Invalid query parameters.',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
  },
})

export function registerCategoriesRoute(
  router: OpenAPIHono,
  db: Kysely<DB>,
  cache: RouteCache,
): void {
  router.openapi(listRoute, async (c) => {
    const query = c.req.valid('query')
    const body = await cachedJson(
      cache.client,
      {
        namespace: CACHE_NAMESPACES.reference,
        key: `categories:${hashQuery(query)}`,
        ttlSeconds: cache.ttls.referenceSeconds,
        maxValueBytes: cache.ttls.maxValueBytes,
      },
      async () => {
        const items = await listCategories(db, query.group)
        return { data: items.map(toPublicCategory) }
      },
    )
    return c.json(body, 200)
  })
}

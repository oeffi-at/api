// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createRoute, z } from '@hono/zod-openapi'
import type { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'

import {
  listActiveEditorialNotices,
  type ActiveEditorialNotice,
} from '../../modules/editorial-notices/editorial-notices-repository.js'
import type { EditorialNoticeScope } from '../../platform/database/types.js'
import type { DB } from '../../platform/database/types.js'
import { errorEnvelopeSchema } from './dto.js'

const scopeSchema = z.enum(['global', 'line', 'station', 'disruption'])

export const editorialNoticeSchema = z
  .object({
    id: z.number().int(),
    scope_type: scopeSchema,
    scope_id: z.string().nullable(),
    title: z.string().nullable(),
    text: z.string(),
    text_html: z.string(),
    valid_from: z.string().nullable(),
    valid_until: z.string().nullable(),
  })
  .openapi('EditorialNotice')

export function toPublicEditorialNotice(
  notice: ActiveEditorialNotice,
): z.infer<typeof editorialNoticeSchema> {
  return {
    id: notice.id,
    scope_type: notice.scopeType,
    scope_id: notice.scopeId,
    title: notice.title,
    text: notice.text,
    text_html: notice.textHtml,
    valid_from: notice.validFrom?.toISOString() ?? null,
    valid_until: notice.validUntil?.toISOString() ?? null,
  }
}

const listRoute = createRoute({
  method: 'get',
  path: '/v1/editorial-notices',
  summary: 'List currently active editorial notices.',
  request: {
    query: z.object({ scope_type: scopeSchema.optional(), scope_id: z.string().min(1).optional() }),
  },
  responses: {
    200: {
      description: 'Active notices whose validity window includes the current time.',
      content: {
        'application/json': {
          schema: z.object({ data: z.array(editorialNoticeSchema) }),
        },
      },
    },
    400: {
      description: 'Invalid query parameters.',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
  },
})

export function registerEditorialNoticesRoute(router: OpenAPIHono, db: Kysely<DB>): void {
  router.openapi(listRoute, async (c) => {
    const query = c.req.valid('query')
    // Intentionally uncached: a notice must appear/disappear exactly at its
    // validity boundary without waiting for a TTL, and this table is tiny.
    const notices = await listActiveEditorialNotices(db, {
      scopeType: query.scope_type as EditorialNoticeScope | undefined,
      scopeId: query.scope_id,
    })
    return c.json({ data: notices.map(toPublicEditorialNotice) }, 200)
  })
}

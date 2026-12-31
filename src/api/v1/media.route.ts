// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createRoute, z } from '@hono/zod-openapi'
import type { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'

import type { DB } from '../../platform/database/types.js'
import { AppError } from '../../platform/errors/app-error.js'
import { errorEnvelopeSchema } from './dto.js'

/**
 * GET /v1/media/{file} — serves a mirrored news image (see
 * modules/disruptions/media-mirroring.ts). Port of legacy's
 * api/media/index.php: filename is validated
 * as a bare basename via the zod pattern below. The bytes and their real,
 * sniffed-at-mirror-time MIME type are read straight from
 * `disruption_media` (migration 20260917100000) — no local filesystem
 * involved, so an update of the application never loses them.
 */

const getRoute = createRoute({
  method: 'get',
  path: '/v1/media/{file}',
  summary: 'Serves a mirrored news image.',
  request: {
    params: z.object({
      // No path separators or leading dot — matches the filenames
      // downloadMedia() itself ever generates; nothing here is used as a
      // filesystem path, but the shape stays intentionally narrow anyway.
      file: z.string().regex(/^[^/\\]+$/),
    }),
  },
  responses: {
    200: {
      description: 'The image file (Content-Type reflects the sniffed real MIME type).',
      content: {
        'application/octet-stream': {
          schema: z.string().openapi({ type: 'string', format: 'binary' }),
        },
      },
    },
    404: {
      description: 'No such media row, or it has no bytes stored.',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
  },
})

export function registerMediaRoute(router: OpenAPIHono, db: Kysely<DB>): void {
  router.openapi(getRoute, async (c) => {
    const { file } = c.req.valid('param')
    const row = await db
      .selectFrom('disruption_media')
      .select(['bytes', 'content_type'])
      .where('filename', '=', file)
      .executeTakeFirst()

    if (!row || row.bytes === null || row.content_type === null) {
      throw new AppError('not_found', 404, 'Media file not found')
    }

    c.header('Cache-Control', 'public, max-age=2592000')
    c.header('X-Content-Type-Options', 'nosniff')
    // Buffer's ArrayBufferLike type (may include SharedArrayBuffer) is
    // narrower than what Hono's c.body() accepts — a plain Uint8Array
    // view sidesteps the mismatch.
    return c.body(new Uint8Array(row.bytes), 200, { 'Content-Type': row.content_type })
  })
}

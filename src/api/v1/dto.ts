// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from '@hono/zod-openapi'

/**
 * Shared response building blocks for the /v1 API — the uniform envelope
 * and pagination form decided in ADR-0006: `{data, meta?}` for both list
 * and detail endpoints, and one pagination shape
 * `{page, per_page, total_items, total_pages}` for every paginated list
 * (replacing legacy's two/three incompatible forms).
 */

export const paginationSchema = z
  .object({
    page: z.number().int().openapi({ example: 1 }),
    per_page: z.number().int().openapi({ example: 20 }),
    total_items: z.number().int().openapi({ example: 42 }),
    total_pages: z.number().int().openapi({ example: 3 }),
  })
  .openapi('Pagination')

export const errorEnvelopeSchema = z
  .object({
    error: z.object({
      code: z.string(),
      message: z.string(),
      details: z.unknown().optional(),
    }),
  })
  .openapi('Error')

export function buildPaginationMeta(page: number, perPage: number, totalItems: number) {
  return {
    page,
    per_page: perPage,
    total_items: totalItems,
    total_pages: perPage > 0 ? Math.ceil(totalItems / perPage) : 0,
  }
}

export const MAX_PER_PAGE = 100
export const DEFAULT_PER_PAGE = 20

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createRoute, z } from '@hono/zod-openapi'
import type { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'

import {
  findDisruptionByPublicId,
  listDisruptions,
} from '../../modules/disruptions/disruptions-read-repository.js'
import { findCurrentSlugByLegacyId } from '../../modules/disruptions/redirects-repository.js'
import {
  CACHE_NAMESPACES,
  disabledProvidersKeyPart,
  disruptionDetailCacheKey,
  hashQuery,
} from '../../platform/cache/cache-key.js'
import { cachedJson } from '../../platform/cache/cached.js'
import type { RouteCache } from '../../platform/cache/cache-ttls.js'
import type { DB } from '../../platform/database/types.js'
import { AppError } from '../../platform/errors/app-error.js'
import { notModified, weakJsonEtag } from '../../platform/http/etag.js'
import { DEFAULT_PER_PAGE, MAX_PER_PAGE, buildPaginationMeta, errorEnvelopeSchema } from './dto.js'
import {
  isoDateTimeQuerySchema,
  lifecycleQuerySchema,
  lineIdsQuerySchema,
  noticeTypeQuerySchema,
} from './shared/query-params.js'
import { resolveStationScope } from './station-scope.js'
import {
  detailResponseSchema,
  isTranslatable,
  listResponseSchema,
  resolveLocationScopes,
  toPublicDisruption,
  toPublicUpdates,
} from './disruption-model.js'

/**
 * GET /v1/disruptions (list) and GET /v1/disruptions/{id} (detail) — the
 * unified, provider-agnostic disruptions endpoint (ADR-0005): Wiener
 * Linien and future providers are distinguished via `provider`/`operator`
 * fields and filters, never separate endpoints.
 *
 * The list response has no `updates` field at all (not just an empty
 * array) — a dedicated, mandatory test (ListVsDetailHistoryTest's
 * successor, see tests/integration) checks this shape difference
 * directly, carrying over legacy's performance guarantee.
 */

/**
 * Obergrenze für `text`: eine Titelsuche braucht keine Kilobytes, und jeder
 * neue Wert ist ein eigener Cache-Schlüssel mit `ilike`-Scan dahinter.
 */
const MAX_TEXT_LENGTH = 200

/** Only Wiener Linien data carries stop references (ADR-0023/0027), see `station_id`. */
const STATION_PROVIDER = 'wiener-linien'

function invalidListQuery(path: string, message: string): AppError {
  return new AppError('invalid_query', 400, 'Invalid query parameters', {
    issues: [{ path, message }],
  })
}

const listQuerySchema = z.object({
  status: z.enum(['active', 'deleted', 'all']).optional(),
  kind: z.enum(['disruption', 'construction', 'elevator']).optional(),
  provider: z.string().optional(),
  operator: z.string().optional(),
  category_id: z.coerce.number().int().optional().openapi({
    deprecated: true,
    description:
      'Deprecated (ADR-0054): provider category ids are not stable across providers. Use `kind` and `type` instead. Still honoured until the next major version.',
  }),
  line_ids: lineIdsQuerySchema,
  station_id: z.coerce.number().int().positive().optional().openapi({
    example: 60201234,
    description:
      "ADR-0054: Abfahrtsmonitor station id (GET /v1/stations). Keeps disruptions naming one of this station's platforms plus line-wide disruptions on one of its lines — the same scope as GET /v1/stations/{id}/disruptions, but with every other filter and paging of this list. Only Wiener Linien data carries stop references, so this restricts to that provider; combining it with another `provider` or with `line_ids` is rejected. Unknown station: 404.",
  }),
  type: noticeTypeQuerySchema,
  text: z
    .string()
    .max(MAX_TEXT_LENGTH)
    .optional()
    .openapi({
      description: `Case-insensitive substring of the title (at most ${MAX_TEXT_LENGTH} characters).`,
    }),
  from: isoDateTimeQuerySchema('from'),
  to: isoDateTimeQuerySchema('to'),
  lifecycle: lifecycleQuerySchema,
  group: z.enum(['incident']).optional().openapi({
    description:
      'ADR-0047: `incident` lists one entry per incident instead of one per message. Of the members matching all other filters, the active one is listed (else the one that ended last), with the whole incident in its `incident` field; messages without an incident are listed as usual. Counting and paging are per entry.',
  }),
  page: z.coerce.number().int().positive().optional().default(1),
  per_page: z.coerce
    .number()
    .int()
    .positive()
    .max(MAX_PER_PAGE)
    .optional()
    .default(DEFAULT_PER_PAGE),
})

const listRoute = createRoute({
  method: 'get',
  path: '/v1/disruptions',
  summary:
    'List disruptions across all providers, filterable by status/kind/provider/operator/category/line/text/time range.',
  request: { query: listQuerySchema },
  responses: {
    200: {
      description: 'Disruptions matching the given filters.',
      content: { 'application/json': { schema: listResponseSchema } },
    },
    304: {
      description:
        "Not modified — matches the request's If-None-Match (weak `ETag` over the response, ADR-0051).",
    },
    400: {
      description: 'Invalid query parameters.',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
    404: {
      description: 'No such station (`station_id`).',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
  },
})

const detailRoute = createRoute({
  method: 'get',
  path: '/v1/disruptions/{id}',
  summary: 'Full detail for a single disruption, including its update history.',
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: {
      description: 'The disruption.',
      content: { 'application/json': { schema: detailResponseSchema } },
    },
    301: {
      description:
        'This id is a migrated legacy numeric id (ADR-0007) — redirects to the current slug via Location.',
    },
    404: {
      description: 'No disruption with this id/slug exists.',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
  },
})

export function registerDisruptionsRoutes(
  router: OpenAPIHono,
  db: Kysely<DB>,
  cache: RouteCache,
  /** Providers to hide from every response here — see OEBB_ENABLED in platform/config/env.ts. */
  disabledProviders: string[] = [],
): void {
  // Folded into both cache keys below so a change in `disabledProviders`
  // (an OEBB_ENABLED flip, deployed) can never serve a response cached
  // under the previous setting — Redis entries are keyed by request shape
  // alone and would otherwise outlive the TTL-independent config change
  // that's supposed to hide a provider immediately.
  const disabledProvidersKey = disabledProvidersKeyPart(disabledProviders)

  router.openapi(listRoute, async (c) => {
    // Validation (including the parsed line_ids/from/to above) already ran
    // through the router's defaultHook, so anything reaching here is sound.
    const query = c.req.valid('query')
    if (
      query.station_id !== undefined &&
      query.provider !== undefined &&
      query.provider !== STATION_PROVIDER
    ) {
      throw invalidListQuery(
        'station_id',
        `\`station_id\` only works with provider \`${STATION_PROVIDER}\``,
      )
    }
    if (query.station_id !== undefined && query.line_ids !== undefined) {
      throw invalidListQuery('station_id', '`station_id` cannot be combined with `line_ids`')
    }

    // Der Key entsteht aus dem *validierten* Objekt, nicht aus dem rohen
    // Query-String: sonst wären `?status=active&kind=elevator` und
    // `?kind=elevator&status=active` zwei Einträge für dieselbe Antwort
    // (siehe hashQuery in platform/cache/cache-key.ts).
    const body = await cachedJson(
      cache.client,
      {
        namespace: CACHE_NAMESPACES.disruptions,
        // v8: `stop_notice.group` also names an earlier notice without a message (ADR-0044 Nachtrag 2026-12-02); v7: `incident`, `group` (ADR-0047); v6: `related` order, `repeat_count`, `relation`, `is_stop_notice` (ADR-0040 Nachtrag 2026-11); v5: `stop_notice.group` from the parent disruption (ADR-0044 Nachtrag); v4: `stop_notice` (ADR-0044); v3: `source_url` (ADR-0042); v2: `related` (ADR-0040).
        key: `list:v8:${disabledProvidersKey}:${hashQuery(query)}`,
        ttlSeconds: cache.ttls.disruptionsSeconds,
        maxValueBytes: cache.ttls.maxValueBytes,
      },
      async () => {
        let station: { rbls: number[]; lineIds: number[] } | undefined
        if (query.station_id !== undefined) {
          const scope = await resolveStationScope(db, query.station_id)
          if (!scope) {
            throw new AppError('not_found', 404, 'Station not found')
          }
          station = scope
        }
        const { items, totalItems } = await listDisruptions(db, {
          status: query.status,
          kind: query.kind,
          provider: station ? STATION_PROVIDER : query.provider,
          operator: query.operator,
          categoryId: query.category_id,
          lineIds: station ? station.lineIds : query.line_ids,
          relatedStopRbls: station?.rbls,
          types: query.type,
          text: query.text,
          from: query.from,
          to: query.to,
          lifecycle: query.lifecycle,
          group: query.group,
          page: query.page,
          perPage: query.per_page,
          excludedProviders: disabledProviders,
        })
        const locationByItem = await resolveLocationScopes(db, items)
        return {
          data: items.map((item) => toPublicDisruption(item, locationByItem.get(item.id))),
          meta: { pagination: buildPaginationMeta(query.page, query.per_page, totalItems) },
        }
      },
    )

    const unchanged = notModified(c, weakJsonEtag(body))
    if (unchanged) return unchanged
    return c.json(body, 200)
  })

  router.openapi(detailRoute, async (c) => {
    const { id } = c.req.valid('param')

    // Nur der Treffer wird gecacht — `shouldCache` verhindert, dass ein
    // `null` als Negativeintrag landet. Der 301-Weiterleitungspfad für alte
    // numerische Legacy-IDs (ADR-0007) und die 404 bleiben damit ungecacht:
    // beide sind selten, und ein Negativeintrag hielte eine gerade erst
    // importierte Störung bis zum Ablauf der TTL künstlich unsichtbar.
    const detail = await cachedJson(
      cache.client,
      {
        namespace: CACHE_NAMESPACES.disruptions,
        key: disruptionDetailCacheKey(disabledProviders, id),
        ttlSeconds: cache.ttls.disruptionsSeconds,
        maxValueBytes: cache.ttls.maxValueBytes,
        shouldCache: (value) => value !== null,
      },
      async () => (await findDisruptionByPublicId(db, id, disabledProviders)) ?? null,
    )
    if (detail) {
      const locationByItem = await resolveLocationScopes(db, [detail])
      return c.json(
        {
          data: {
            ...toPublicDisruption(detail, locationByItem.get(detail.id)),
            updates: toPublicUpdates(detail.updates, isTranslatable(detail.provider)),
          },
        },
        200,
      )
    }

    // Not a current slug — check whether it's a migrated legacy numeric id
    // (ADR-0007) before giving up with 404.
    const redirectSlug = await findCurrentSlugByLegacyId(db, id)
    if (redirectSlug) {
      return c.redirect(`/v1/disruptions/${redirectSlug}`, 301)
    }

    throw new AppError('not_found', 404, 'Disruption not found')
  })
}

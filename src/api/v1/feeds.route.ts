// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto'

import { createRoute, z } from '@hono/zod-openapi'
import type { OpenAPIHono } from '@hono/zod-openapi'
import type { Context } from 'hono'
import type { Kysely } from 'kysely'

import { listDisruptions } from '../../modules/disruptions/disruptions-read-repository.js'
import {
  CACHE_NAMESPACES,
  disabledProvidersKeyPart,
  hashQuery,
} from '../../platform/cache/cache-key.js'
import { cachedJson } from '../../platform/cache/cached.js'
import type { RouteCache } from '../../platform/cache/cache-ttls.js'
import type { DB } from '../../platform/database/types.js'
import { errorEnvelopeSchema } from './dto.js'
import { resolveLocationScopes, toPublicDisruption } from './disruption-model.js'
import { lineIdsQuerySchema } from './shared/query-params.js'
import { buildAtomFeed, buildRssFeed, toFeedEntry } from './feed-xml.js'
import type { FeedMeta } from './feed-xml.js'

/**
 * GET /v1/feeds/disruptions.rss and GET /v1/feeds/disruptions.atom — public
 * syndication feeds of the disruptions happening right now (issue #39,
 * ADR-0036), for feed readers such as Feedly.
 *
 * "Happening right now" = what GET /v1/disruptions returns for
 * `status=active&lifecycle=current`, narrowed to disruptions that have
 * already started, and without elevator outages and news items (their
 * start_time is a repair slot or a publication date, not an outage start).
 *
 * Both formats are rendered from the same entries (feed-xml.ts). The body
 * is cached in the `disruptions` namespace — every import already bumps it —
 * and carries a strong ETag over its own bytes, so a polling reader gets a
 * 304 until something actually changed.
 */

export interface FeedConfig {
  /** Frontend origin the item links point to (PUBLIC_SITE_URL). */
  siteUrl: string
  /**
   * Public API origin for `rel="self"` and absolute media URLs
   * (PUBLIC_API_URL, which has a default). Unset, as in tests that build
   * the app without config → derived from the request URL.
   */
  apiUrl?: string
}

/** Upper bound on entries per feed — far above the usual number of concurrent disruptions. */
export const MAX_FEED_ENTRIES = 100

const CACHE_CONTROL = 'public, max-age=60'

const FEED_TITLE = 'öffi.at – Aktuelle Störungen'
const FEED_DESCRIPTION = 'Laufende Störungen im öffentlichen Verkehr, bereitgestellt von öffi.at.'
const FEED_LANGUAGE = 'de-AT'

const feedQuerySchema = z.object({
  provider: z.string().optional(),
  operator: z.string().optional(),
  line_ids: lineIdsQuerySchema,
})

type FeedQuery = z.infer<typeof feedQuerySchema>

const FORMATS = {
  rss: { contentType: 'application/rss+xml', build: buildRssFeed },
  atom: { contentType: 'application/atom+xml', build: buildAtomFeed },
} as const

type FeedFormat = keyof typeof FORMATS

function feedRoute(format: FeedFormat) {
  const { contentType } = FORMATS[format]
  return createRoute({
    method: 'get',
    path: `/v1/feeds/disruptions.${format}`,
    summary: `${format === 'rss' ? 'RSS 2.0' : 'Atom 1.0'} feed of disruptions happening right now.`,
    description:
      "Active, current (ADR-0035) disruptions that have already started, excluding elevator outages and news items; at most 100 entries, German only. Entry id/link is the frontend detail page of the disruption (ADR-0007 public id). An entry's update time moves only when its text changes. Supports `If-None-Match`.",
    request: { query: feedQuerySchema },
    responses: {
      200: {
        description: 'The feed document.',
        content: { [contentType]: { schema: z.string() } },
      },
      304: {
        description: "Not modified — matches the request's If-None-Match.",
      },
      400: {
        description: 'Invalid query parameters.',
        content: { 'application/json': { schema: errorEnvelopeSchema } },
      },
    },
  })
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

/** Canonical self URL — built from the validated query so it never echoes junk back. */
function selfUrl(apiOrigin: string, format: FeedFormat, query: FeedQuery): string {
  const params = new URLSearchParams()
  if (query.provider) params.set('provider', query.provider)
  if (query.operator) params.set('operator', query.operator)
  if (query.line_ids) params.set('line_ids', query.line_ids.join(','))
  const search = params.toString()
  return `${apiOrigin}/v1/feeds/disruptions.${format}${search ? `?${search}` : ''}`
}

function etagOf(body: string): string {
  return `"${createHash('sha1').update(body).digest('hex')}"`
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) {
    return false
  }
  return header
    .split(',')
    .map((candidate) => candidate.trim().replace(/^W\//, ''))
    .some((candidate) => candidate === etag || candidate === '*')
}

export function registerFeedsRoutes(
  router: OpenAPIHono,
  db: Kysely<DB>,
  cache: RouteCache,
  config: FeedConfig,
  /** Providers to hide — same meaning as for GET /v1/disruptions (OEBB_ENABLED). */
  disabledProviders: string[] = [],
): void {
  const disabledProvidersKey = disabledProvidersKeyPart(disabledProviders)
  const siteUrl = trimTrailingSlash(config.siteUrl)

  async function respond(c: Context, format: FeedFormat, query: FeedQuery) {
    const apiOrigin = trimTrailingSlash(config.apiUrl ?? new URL(c.req.url).origin)

    const body = await cachedJson(
      cache.client,
      {
        namespace: CACHE_NAMESPACES.disruptions,
        // The origin is part of the body (self link, media URLs) when it is
        // derived from the request, so it is part of the key as well.
        key: `feed:v2:${format}:${disabledProvidersKey}:${apiOrigin}:${hashQuery(query)}`,
        ttlSeconds: cache.ttls.disruptionsSeconds,
        maxValueBytes: cache.ttls.maxValueBytes,
      },
      async () => {
        const now = new Date()
        const { items } = await listDisruptions(db, {
          status: 'active',
          lifecycle: ['active', 'planned'],
          now,
          startedBy: now,
          excludeKinds: ['elevator'],
          excludeNews: true,
          withoutRelated: true,
          provider: query.provider,
          operator: query.operator,
          lineIds: query.line_ids,
          excludedProviders: disabledProviders,
          page: 1,
          perPage: MAX_FEED_ENTRIES,
        })
        const locationByItem = await resolveLocationScopes(db, items)
        // Campaigns (ADR-0050, Nachtrag 2026-12-05) are no disruptions: not in the feed.
        const entries = items
          .filter((item) => !item.isCampaign)
          .map((item) =>
            toFeedEntry(toPublicDisruption(item, locationByItem.get(item.id)), {
              siteUrl,
              apiOrigin,
            }),
          )
        const meta: FeedMeta = {
          title: FEED_TITLE,
          description: FEED_DESCRIPTION,
          siteUrl,
          selfUrl: selfUrl(apiOrigin, format, query),
          language: FEED_LANGUAGE,
        }
        return FORMATS[format].build(entries, meta)
      },
    )

    const etag = etagOf(body)
    c.header('ETag', etag)
    c.header('Cache-Control', CACHE_CONTROL)
    if (matchesIfNoneMatch(c.req.header('If-None-Match'), etag)) {
      return c.body(null, 304)
    }
    c.header('Content-Type', `${FORMATS[format].contentType}; charset=utf-8`)
    return c.body(body, 200)
  }

  router.openapi(feedRoute('rss'), (c) => respond(c, 'rss', c.req.valid('query')))
  router.openapi(feedRoute('atom'), (c) => respond(c, 'atom', c.req.valid('query')))
}

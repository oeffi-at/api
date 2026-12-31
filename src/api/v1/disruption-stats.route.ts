// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createRoute, z } from '@hono/zod-openapi'
import type { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'

import { getDisruptionStats } from '../../modules/disruptions/disruption-stats-repository.js'
import {
  DEFAULT_STATS_RANGE_DAYS,
  DEFAULT_TOP_LINES,
  MAX_STATS_RANGE_DAYS,
  MAX_TOP_LINES,
  NOTICE_TYPES,
  STATS_INTERVALS,
  STATS_TIMEZONE,
  resolveStatsInterval,
  resolveStatsRange,
  validateStatsRange,
} from '../../modules/disruptions/domain/disruption-stats.js'
import {
  CACHE_NAMESPACES,
  disabledProvidersKeyPart,
  hashQuery,
} from '../../platform/cache/cache-key.js'
import { cachedJson } from '../../platform/cache/cached.js'
import type { RouteCache } from '../../platform/cache/cache-ttls.js'
import type { DB } from '../../platform/database/types.js'
import { AppError } from '../../platform/errors/app-error.js'
import { getClientIp } from '../../platform/security/client-ip.js'
import type { TrustedProxies } from '../../platform/security/client-ip.js'
import { createSharedRateLimiter } from '../../platform/security/shared-rate-limiter.js'
import {
  isoDateTimeQuerySchema,
  lineIdsQuerySchema,
  noticeTypeQuerySchema,
} from './shared/query-params.js'
import { errorEnvelopeSchema } from './dto.js'
import { lineSchema, toPublicLine } from './lines.route.js'
import { resolveStationScope } from './station-scope.js'

/**
 * GET /v1/disruptions/stats — aggregated disruption statistics (ADR-0043):
 * total, per display type, a zero-filled timeline and the most affected
 * lines, over one shared filter (lines, Abfahrtsmonitor station, type,
 * provider/operator, time window).
 */

const STATION_PROVIDER = 'wiener-linien'

/**
 * Every distinct filter combination is its own cache entry and costs three
 * aggregate queries over up to 1098 days, so requests are limited per
 * client like the monitor endpoints. The statistics page
 * debounces filter changes; 30 per minute leaves ample room for it.
 */
const RATE_LIMIT_WINDOW_MS = 60_000
const RATE_LIMIT_MAX_PER_WINDOW = 30

const statsQuerySchema = z.object({
  line_ids: lineIdsQuerySchema,
  station_id: z.coerce
    .number()
    .int()
    .positive()
    .optional()
    .openapi({
      example: 60201234,
      description: `Abfahrtsmonitor station id (GET /v1/monitor/stations). Counts disruptions naming one of this station's platforms, plus line-wide disruptions on one of its lines — the same scope as GET /v1/monitor/stations/{id}/disruptions, but over the whole time window. Only ${STATION_PROVIDER} data carries stop references, so this restricts to that provider; combining it with another \`provider\` is rejected. Unknown station: 404.`,
    }),
  type: noticeTypeQuerySchema,
  provider: z.string().optional(),
  operator: z.string().optional(),
  from: isoDateTimeQuerySchema('from').openapi({
    example: '2026-08-01',
    description: `Inclusive start of the window (ISO 8601 date or date-time). Default: ${DEFAULT_STATS_RANGE_DAYS} days before \`to\`. A disruption counts when its begin (\`start_time\`, or \`first_seen_at\` if unknown) lies in [from, to).`,
  }),
  to: isoDateTimeQuerySchema('to').openapi({
    example: '2026-11-01',
    description: `Exclusive end of the window. Default: now (rounded down to the minute). At most ${MAX_STATS_RANGE_DAYS} days after \`from\`.`,
  }),
  interval: z
    .enum([...STATS_INTERVALS, 'auto'])
    .optional()
    .default('auto')
    .openapi({
      description:
        'Timeline bucket size. `auto`: `day` up to 62 days, `week` (starting Monday) up to 366 days, else `month`.',
    }),
  top_lines: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_TOP_LINES)
    .optional()
    .default(DEFAULT_TOP_LINES)
    .openapi({ description: 'How many lines `top_lines` lists at most.' }),
})

const noticeTypeSchema = z.enum(NOTICE_TYPES).openapi('NoticeType')

const statsSchema = z
  .object({
    total: z.number().int().openapi({
      description:
        'Counted events: an incident (ADR-0047) counts once, however many messages it has; every other disruption counts on its own. The same holds for `by_type`, `timeline` and `top_lines`.',
    }),
    by_type: z
      .array(z.object({ type: noticeTypeSchema, count: z.number().int() }))
      .openapi({ description: 'Every display type, in fixed order, including zero counts.' }),
    timeline: z
      .array(
        z.object({
          bucket_start: z.string().openapi({
            description: `Start of the bucket: local midnight in ${STATS_TIMEZONE}, as an RFC 3339 UTC instant.`,
            example: '2026-09-30T22:00:00.000Z',
          }),
          count: z.number().int(),
        }),
      )
      .openapi({
        description:
          'Every bucket overlapping the window, in order, including zero counts. The first and last bucket can extend beyond the window; only disruptions inside the window are counted.',
      }),
    top_lines: z.array(z.object({ line: lineSchema, count: z.number().int() })).openapi({
      description:
        'Lines with the most counted disruptions, descending (ties by name). A disruption counts for every line it affects, an incident once per line of any of its messages; with `line_ids`, only those lines are ranked.',
    }),
  })
  .openapi('DisruptionStats')

const statsResponseSchema = z.object({
  data: statsSchema,
  meta: z.object({
    from: z.string(),
    to: z.string(),
    interval: z.enum(STATS_INTERVALS),
    timezone: z.literal(STATS_TIMEZONE),
  }),
})

const statsRoute = createRoute({
  method: 'get',
  path: '/v1/disruptions/stats',
  summary:
    'Disruption statistics — total, per type, timeline and most affected lines — filterable by line, station, type, provider/operator and time window.',
  request: { query: statsQuerySchema },
  responses: {
    200: {
      description:
        'Statistics over all disruptions (active and ended) whose begin lies in the window.',
      content: { 'application/json': { schema: statsResponseSchema } },
    },
    400: {
      description: 'Invalid query parameters.',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
    404: {
      description: 'No such station (`station_id`).',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
    429: {
      description: 'Too many requests from this client.',
      headers: z.object({
        'Retry-After': z.string().openapi({
          description:
            'Seconds until the current rate-limit window ends and requests are accepted again (integer, at least 1).',
          example: '42',
        }),
      }),
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
  },
})

function invalidQuery(path: string, message: string): AppError {
  return new AppError('invalid_query', 400, 'Invalid query parameters', {
    issues: [{ path, message }],
  })
}

/**
 * Must be registered before GET /v1/disruptions/{id}: otherwise `stats`
 * would be looked up as a disruption id.
 */
export function registerDisruptionStatsRoute(
  router: OpenAPIHono,
  db: Kysely<DB>,
  cache: RouteCache,
  /** Whose forwarding headers may be believed — see platform/security/client-ip.ts. */
  trustedProxies: TrustedProxies,
  /** Providers to hide — see OEBB_ENABLED in platform/config/env.ts. */
  disabledProviders: string[] = [],
): void {
  const disabledProvidersKey = disabledProvidersKeyPart(disabledProviders)
  const rateLimiter = createSharedRateLimiter(
    cache.client,
    'disruption-stats',
    RATE_LIMIT_WINDOW_MS,
    RATE_LIMIT_MAX_PER_WINDOW,
  )

  router.openapi(statsRoute, async (c) => {
    const clientIp = getClientIp(c, trustedProxies)
    const limit = await rateLimiter.check(clientIp)
    if (!limit.allowed) {
      throw new AppError('rate_limited', 429, 'Too many statistics requests', undefined, {
        'Retry-After': String(limit.retryAfterSeconds),
      })
    }

    const query = c.req.valid('query')

    const { from, to } = resolveStatsRange(query.from, query.to, new Date())
    const rangeError = validateStatsRange(from, to)
    if (rangeError) {
      throw invalidQuery(query.from ? 'from' : 'to', rangeError)
    }
    if (
      query.station_id !== undefined &&
      query.provider !== undefined &&
      query.provider !== STATION_PROVIDER
    ) {
      throw invalidQuery(
        'station_id',
        `\`station_id\` only works with provider \`${STATION_PROVIDER}\``,
      )
    }
    const interval = resolveStatsInterval(query.interval, from, to)

    // Keyed by the resolved window, so default requests share an entry
    // per minute instead of one per request.
    const effectiveQuery = { ...query, from, to, interval }
    const body = await cachedJson(
      cache.client,
      {
        namespace: CACHE_NAMESPACES.disruptions,
        key: `stats:v3:${disabledProvidersKey}:${hashQuery(effectiveQuery)}`,
        // Aggregates over long windows are expensive and change slowly.
        ttlSeconds: cache.ttls.referenceSeconds,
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

        const stats = await getDisruptionStats(db, {
          from,
          to,
          interval,
          topLines: query.top_lines,
          types: query.type,
          provider: station ? STATION_PROVIDER : query.provider,
          operator: query.operator,
          lineIds: query.line_ids,
          station,
          excludedProviders: disabledProviders,
        })

        return {
          data: {
            total: stats.total,
            by_type: stats.byType,
            timeline: stats.timeline.map((bucket) => ({
              bucket_start: bucket.bucketStart.toISOString(),
              count: bucket.count,
            })),
            top_lines: stats.topLines.map((entry) => ({
              line: toPublicLine(entry.line),
              count: entry.count,
            })),
          },
          meta: {
            from: from.toISOString(),
            to: to.toISOString(),
            interval,
            timezone: STATS_TIMEZONE,
          },
        }
      },
    )

    return c.json(body, 200)
  })
}

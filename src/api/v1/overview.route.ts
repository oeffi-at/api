// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createRoute, z } from '@hono/zod-openapi'
import type { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'

import { listDisruptions } from '../../modules/disruptions/disruptions-read-repository.js'
import { listActiveEditorialNotices } from '../../modules/editorial-notices/editorial-notices-repository.js'
import { listLines } from '../../modules/lines/lines-repository.js'
import { CACHE_NAMESPACES, disabledProvidersKeyPart } from '../../platform/cache/cache-key.js'
import { cachedJson } from '../../platform/cache/cached.js'
import type { RouteCache } from '../../platform/cache/cache-ttls.js'
import type { DB } from '../../platform/database/types.js'
import { notModified, weakJsonEtag } from '../../platform/http/etag.js'
import { contextSchema, createContextLoader } from './context.route.js'
import type { WeatherContextConfig } from './context.route.js'
import { disruptionSummarySchema, toDisruptionSummary } from './disruption-summary.js'
import { resolveLocationScopes, toPublicDisruption } from './disruption-model.js'
import { editorialNoticeSchema, toPublicEditorialNotice } from './editorial-notices.route.js'
import { lineSchema, toPublicLine } from './lines.route.js'

/**
 * Obergrenze für die Zahl der Meldungen in einer Antwort. Üblich sind
 * 80–120 aktive Meldungen; die Grenze schützt nur vor Ausreißern
 * (`truncated: true`, ADR-0051).
 */
export const OVERVIEW_MAX_DISRUPTIONS = 1000

const overviewSchema = z
  .object({
    disruptions: z.array(disruptionSummarySchema).openapi({
      description:
        'All active disruptions in the slim summary form, in the order of `GET /v1/disruptions?status=active`. No pagination.',
    }),
    truncated: z.boolean().openapi({
      description: `\`true\` when more than ${OVERVIEW_MAX_DISRUPTIONS} disruptions are active and the list was cut off.`,
    }),
    lines: z
      .array(lineSchema)
      .openapi({ description: 'As `GET /v1/lines` (without deleted lines).' }),
    context: contextSchema.openapi({ description: 'As `GET /v1/context`.' }),
    editorial_notices: z.array(editorialNoticeSchema).openapi({
      description:
        'Active global editorial notices, as `GET /v1/editorial-notices?scope_type=global`.',
    }),
  })
  .openapi('Overview')

const getRoute = createRoute({
  method: 'get',
  path: '/v1/overview',
  summary: 'Everything the start page needs for its first render, in one response (ADR-0051).',
  description:
    'Bundles the active disruptions (slim form), lines, context and global editorial notices. Sends a weak `ETag` over the whole response except `context.server_time`; a matching `If-None-Match` gets `304` without a body. Clients that poll `GET /v1/context` reload this only when `revision` changes.',
  responses: {
    200: {
      description: 'Overview.',
      content: { 'application/json': { schema: z.object({ data: overviewSchema }) } },
    },
    304: { description: "Not modified — matches the request's If-None-Match." },
  },
})

/**
 * Hält den zuletzt gebauten Meldungsteil im Prozess, auch ohne Redis, und
 * lässt gleichzeitige Anfragen einen laufenden Aufbau teilen. Der teure Teil
 * (bis zu 1 000 Meldungen samt Orten) läuft so höchstens einmal je Revision
 * und TTL, wie viele Anfragen auch kommen.
 */
export function createProcessMemo<T>(ttlMs: number, now: () => number = Date.now) {
  let entry: { key: string; value: T; expiresAt: number } | null = null
  const running = new Map<string, Promise<T>>()
  return (key: string, produce: () => Promise<T>): Promise<T> => {
    if (entry && entry.key === key && now() < entry.expiresAt) return Promise.resolve(entry.value)
    const pending = running.get(key)
    if (pending) return pending
    const run = produce()
      .then((value) => {
        entry = { key, value, expiresAt: now() + ttlMs }
        return value
      })
      .finally(() => running.delete(key))
    running.set(key, run)
    return run
  }
}

export function registerOverviewRoute(
  router: OpenAPIHono,
  db: Kysely<DB>,
  weatherConfig: WeatherContextConfig,
  cache: RouteCache,
  disabledProviders: string[] = [],
  routingEnabled = false,
): void {
  const loadContext = createContextLoader(
    db,
    weatherConfig,
    cache,
    disabledProviders,
    routingEnabled,
  )
  const disabledProvidersKey = disabledProvidersKeyPart(disabledProviders)
  const disruptionsMemo = createProcessMemo<{
    disruptions: ReturnType<typeof toDisruptionSummary>[]
    truncated: boolean
  }>(cache.ttls.disruptionsSeconds * 1000)

  router.openapi(getRoute, async (c) => {
    const context = await loadContext()

    const [disruptionsPart, lines, notices] = await Promise.all([
      // Die Revision steht im Schlüssel: ändern sich die Meldungen, entsteht sofort ein neuer
      // Eintrag. Die TTL bleibt wie bei der Liste, weil `related`/`stop_notice` auch von der Zeit abhängen.
      disruptionsMemo(context.revision, () =>
        cachedJson(
          cache.client,
          {
            namespace: CACHE_NAMESPACES.disruptions,
            key: `overview:v1:${disabledProvidersKey}:${context.revision}`,
            ttlSeconds: cache.ttls.disruptionsSeconds,
            maxValueBytes: cache.ttls.maxValueBytes,
          },
          async () => {
            const { items, totalItems } = await listDisruptions(db, {
              status: 'active',
              page: 1,
              perPage: OVERVIEW_MAX_DISRUPTIONS,
              excludedProviders: disabledProviders,
            })
            const locationByItem = await resolveLocationScopes(db, items)
            return {
              disruptions: items.map((item) =>
                toDisruptionSummary(toPublicDisruption(item, locationByItem.get(item.id))),
              ),
              truncated: totalItems > items.length,
            }
          },
        ),
      ),
      cachedJson(
        cache.client,
        {
          namespace: CACHE_NAMESPACES.reference,
          key: 'overview-lines:v1',
          ttlSeconds: cache.ttls.referenceSeconds,
          maxValueBytes: cache.ttls.maxValueBytes,
        },
        async () => (await listLines(db, { includeDeleted: false })).map(toPublicLine),
      ),
      // Wie GET /v1/editorial-notices ungecacht: ein Hinweis soll genau an seiner Gültigkeitsgrenze erscheinen.
      listActiveEditorialNotices(db, { scopeType: 'global' }),
    ])

    const data = {
      ...disruptionsPart,
      lines,
      context,
      editorial_notices: notices.map(toPublicEditorialNotice),
    }
    const etag = weakJsonEtag({ ...data, context: { ...context, server_time: '' } })
    const unchanged = notModified(c, etag)
    if (unchanged) return unchanged
    return c.json({ data }, 200)
  })
}

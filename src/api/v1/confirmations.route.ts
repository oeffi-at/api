// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createRoute, z } from '@hono/zod-openapi'
import type { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'

import { recordConfirmation } from '../../modules/disruptions/confirmations-repository.js'
import { findDisruptionRefByPublicId } from '../../modules/disruptions/disruptions-read-repository.js'
import type { DB } from '../../platform/database/types.js'
import { AppError } from '../../platform/errors/app-error.js'
import { getClientIp } from '../../platform/security/client-ip.js'
import type { TrustedProxies } from '../../platform/security/client-ip.js'
import { createSharedRateLimiter } from '../../platform/security/shared-rate-limiter.js'
import { CACHE_NAMESPACES, disruptionDetailCacheKey } from '../../platform/cache/cache-key.js'
import { invalidateJson } from '../../platform/cache/cached.js'
import type { RouteCache } from '../../platform/cache/cache-ttls.js'
import { errorEnvelopeSchema } from './dto.js'

/**
 * POST /v1/disruptions/{id}/confirmations — the API's first write endpoint
 * (ADR-0012). Purely additive display counter: "N people confirmed this is
 * still happening", never fed back into the disruption's own status/kind.
 *
 * Abuse protection is two-layered (ADR-0012):
 * a per-IP rate limit (this file) and a per-(disruption, client) dedup
 * window (confirmations-repository.ts) — the rate limit alone wouldn't stop
 * one client from repeatedly re-confirming the same disruption within its
 * per-window allowance, and the dedup window alone wouldn't stop a client
 * from confirming many *different* disruptions in a burst.
 *
 * Nachtrag 2026-09-06 (ADR-0021): das Rate-Limit läuft jetzt über den
 * optionalen geteilten Store, mit dem prozesslokalen Limiter als
 * Rückfallebene (shared-rate-limiter.ts). Das **Dedup-Fenster bleibt
 * bewusst ausschließlich in Postgres**: es ist die maßgebliche Grundlage
 * für `confirmation_count`, und ein Store, dessen Einträge bei Neustart
 * oder Speicherdruck verschwinden können, würde dann doppelt zählen. Eine
 * vorgelagerte Redis-Prüfung wurde erwogen und verworfen — sie spart nur
 * das INSERT, nicht die Abfrage des Zählers, den die Antwort ohnehin
 * braucht.
 */

const RATE_LIMIT_WINDOW_MS = 60_000
const RATE_LIMIT_MAX_PER_WINDOW = 10

const responseSchema = z.object({
  data: z.object({
    confirmation_count: z.number().int(),
    already_confirmed: z.boolean().openapi({
      description:
        'true if this client already confirmed this disruption within the dedup window — the count was not incremented again.',
    }),
  }),
})

const route = createRoute({
  method: 'post',
  path: '/v1/disruptions/{id}/confirmations',
  summary:
    'Record a "still happening" confirmation for a disruption (display-only counter, ADR-0012).',
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: {
      description:
        'Confirmation recorded (or already recorded by this client within the dedup window).',
      content: { 'application/json': { schema: responseSchema } },
    },
    404: {
      description: 'No disruption with this id/slug exists.',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
    409: {
      description: 'The disruption is no longer active.',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
    429: {
      description: 'Too many confirmation requests from this client.',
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

export function registerConfirmationsRoute(
  router: OpenAPIHono,
  db: Kysely<DB>,
  trustedProxies: TrustedProxies,
  cache: RouteCache,
  /** Must match the value disruptions.route.ts registers with — see disruptionDetailCacheKey. */
  disabledProviders: string[] = [],
): void {
  // Per-app-instance limiter (created fresh per createV1Router() call, same
  // lifecycle as db/weatherConfig) rather than a module-level singleton —
  // keeps state isolated across separately created app instances (tests).
  // Der Rückfall-Limiter darin ist genau der bisherige.
  const rateLimiter = createSharedRateLimiter(
    cache.client,
    'confirmations',
    RATE_LIMIT_WINDOW_MS,
    RATE_LIMIT_MAX_PER_WINDOW,
  )

  router.openapi(route, async (c) => {
    const { id } = c.req.valid('param')

    const clientIp = getClientIp(c, trustedProxies)
    const limit = await rateLimiter.check(clientIp)
    if (!limit.allowed) {
      throw new AppError('rate_limited', 429, 'Too many confirmation requests', undefined, {
        'Retry-After': String(limit.retryAfterSeconds),
      })
    }

    const ref = await findDisruptionRefByPublicId(db, id, disabledProviders)
    if (!ref) {
      throw new AppError('not_found', 404, 'Disruption not found')
    }
    if (ref.status === 'deleted') {
      throw new AppError('not_confirmable', 409, 'Disruption is no longer active')
    }

    const result = await recordConfirmation(db, ref.id, clientIp)
    if (!result) {
      // Disruption was deleted between the lookup above and the write below — treat as not-found, not a server error.
      throw new AppError('not_found', 404, 'Disruption not found')
    }

    // `confirmation_count` steckt auch in der gecachten Detailantwort. Ohne
    // das hier zeigte ein Neuladen direkt nach dem Bestätigen bis zum
    // Ablauf der TTL noch den alten Zähler.
    //
    // Bewusst nur dieser eine Eintrag und **kein** Namensraum-Bump: der
    // würde sämtliche Störungslisten und -detailseiten auf einmal
    // verwerfen. Während einer großen Störung — also genau dann, wenn
    // Lesezugriffe und Bestätigungen gleichzeitig ihren Höchststand haben —
    // wäre der Cache dadurch praktisch wirkungslos. Die Listen behalten
    // ihre bis zu 30 Sekunden alte Zahl; das ist eine Anzeigegröße
    // (ADR-0012) und in einer Liste nicht wahrnehmbar, anders als auf der
    // Seite, auf der man gerade selbst bestätigt hat.
    //
    // Nur bei einer tatsächlich neu gespeicherten Bestätigung: innerhalb
    // des Dedup-Fensters ändert sich der Zähler nicht.
    if (!result.alreadyConfirmed) {
      await invalidateJson(cache.client, {
        namespace: CACHE_NAMESPACES.disruptions,
        key: disruptionDetailCacheKey(disabledProviders, id),
      })
    }

    return c.json(
      {
        data: {
          confirmation_count: result.confirmationCount,
          already_confirmed: result.alreadyConfirmed,
        },
      },
      200,
    )
  })
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createRoute } from '@hono/zod-openapi'
import type { OpenAPIHono, RouteConfig } from '@hono/zod-openapi'

/**
 * Deprecation policy for /v1 (ADR-0054): a path that moved stays reachable
 * under its old name until the sunset date, answers exactly like its
 * successor (same handler, same caching, same rate limits) and announces
 * the move in three headers:
 *
 * - `Deprecation: @<unix seconds>` (RFC 9745) — since when it is deprecated,
 * - `Sunset: <HTTP date>` (RFC 8594) — after which it may be removed,
 * - `Link: <successor>; rel="successor-version"`.
 *
 * Removal happens only in a major release after the sunset date (Phase 4,
 * S10), never silently.
 */
export const DEPRECATED_SINCE = new Date('2026-12-05T00:00:00Z')
export const SUNSET = new Date('2027-03-31T00:00:00Z')

export function deprecationHeaders(successorPath: string): Record<string, string> {
  return {
    Deprecation: `@${Math.floor(DEPRECATED_SINCE.getTime() / 1000)}`,
    Sunset: SUNSET.toUTCString(),
    Link: `<${successorPath}>; rel="successor-version"`,
  }
}

/**
 * Registers `legacyPath` as a deprecated alias of an already registered
 * route. The request is dispatched internally to the successor path (query
 * string and headers unchanged, so ETag/If-None-Match and client-IP based
 * limits behave the same) and the answer gets the deprecation headers.
 * In OpenAPI the alias shows up with `deprecated: true` and the same
 * parameters and responses as the successor.
 */
export function registerDeprecatedAlias(
  router: OpenAPIHono,
  successor: RouteConfig,
  legacyPath: string,
  operationId: string,
): void {
  const legacy = createRoute({
    ...successor,
    path: legacyPath,
    operationId,
    deprecated: true,
    description: `Deprecated since ${DEPRECATED_SINCE.toISOString().slice(0, 10)}, sunset ${SUNSET.toISOString().slice(0, 10)} (ADR-0054): use \`${successor.path}\`, which answers identically.${successor.description ? `\n\n${successor.description}` : ''}`,
  })
  const toSuccessor = (params: Record<string, string>): string =>
    successor.path.replace(/\{(\w+)\}/g, (_, name: string) =>
      encodeURIComponent(params[name] ?? ''),
    )
  router.openapi(legacy, (async (c: {
    req: { url: string; method: string; raw: Request; param: () => Record<string, string> }
    env: object | undefined
  }) => {
    const url = new URL(c.req.url)
    const successorPath = toSuccessor(c.req.param())
    const response = await router.request(
      successorPath + url.search,
      { method: c.req.method, headers: c.req.raw.headers },
      c.env,
    )
    const headers = new Headers(response.headers)
    for (const [name, value] of Object.entries(deprecationHeaders(successorPath)))
      headers.set(name, value)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }) as never)
}

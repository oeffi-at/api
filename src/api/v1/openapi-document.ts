// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { OpenAPIHono } from '@hono/zod-openapi'

// Node 24 native JSON import attribute.
import pkg from '../../../package.json' with { type: 'json' }
import { applyOperations } from './operations.js'

/**
 * The /v1 contract, built from the registered routes. Written to
 * openapi/openapi.json by platform/openapi/generate.ts and served by
 * app/docs.route.ts, so both always describe the same thing.
 */
export function buildOpenApiDocument(router: OpenAPIHono): Record<string, unknown> {
  const document = router.getOpenAPIDocument({
    openapi: '3.1.0',
    info: {
      title: 'öffi.at API',
      version: pkg.version,
      description: [
        'Public API behind öffi.at: disruptions of Wiener Linien and ÖBB, lines, Abfahrtsmonitor stations with live departures, statistics and feeds. Generated from the implemented routes.',
        '',
        'Versioning (ADR-0054): `/v1` only changes additively. A moved or renamed path stays reachable as a deprecated alias until its sunset date and answers with `Deprecation`, `Sunset` and `Link: <successor>; rel="successor-version"` headers. Removal happens only in a new major version.',
        '',
        'Intended for öffi.at and its embeds; there is no stability promise for third parties.',
      ].join('\n'),
    },
  }) as unknown as Record<string, unknown>
  const missing = applyOperations(document as Parameters<typeof applyOperations>[0])
  if (missing.length > 0) {
    throw new Error(`No operationId/tag in src/api/v1/operations.ts for: ${missing.join(', ')}`)
  }
  return document
}

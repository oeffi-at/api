// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createRoute, z } from '@hono/zod-openapi'
import type { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'

import {
  buildNetworkGeoJson,
  buildStationsGeoJson,
  getMapRevision,
} from '../../modules/map/map-repository.js'
import { cachedGzipText } from '../../platform/cache/cached.js'
import type { RouteCache } from '../../platform/cache/cache-ttls.js'
import type { DB } from '../../platform/database/types.js'
import { matchesIfNoneMatch } from '../../platform/http/etag.js'

/**
 * GET /v1/map — stops + line network as GeoJSON, in one combined response
 * (the original rebuild plan's "Erste Endpoints" listed a single `GET
 * /v1/map`, not per-resource sub-paths) — a deliberate simplification
 * versus legacy's two separately-fetched `GET /api/v2/map/{stations|network}`
 * endpoints (ADR-0005 precedent: "Das bisherige API-Verhalten ist keine
 * zwingende Vorlage für die neue v1"), see
 * docs/adr/0011-static-data-scope-and-map-endpoint.md.
 *
 * No external basemap/tile/geocoding requests are ever involved — this
 * endpoint only ever returns already-imported GeoJSON (docs/PROJECT_GUIDE.md §4:
 * no third-party map/tile/geocoding requests from the frontend).
 *
 * ETag/Cache-Control: the revision (modules/map/map-repository.ts's
 * getMapRevision, written once per successful static-data import, not
 * computed per request) drives a weak ETag; a matching `If-None-Match`
 * short-circuits to 304 before either GeoJSON collection is built. Weak,
 * because the body is compressed afterwards (like ADR-0051). `compress()`
 * skips the 304, so it sets `Vary: Accept-Encoding` itself to carry the same
 * headers as the 200.
 *
 * Serverseitiger Cache (optional, ADR-0021): dieselbe Revision bildet auch
 * den Cache-Key, der Eintrag ist damit von selbst selbstinvalidierend —
 * ändert sich das Netz, ändert sich die Revision und der alte Eintrag ist
 * unerreichbar (kein Namensraum-Bump nötig). Abgelegt wird der fertig
 * serialisierte JSON-Text, gzip-komprimiert: ein Treffer spart damit nicht
 * nur die beiden PostGIS-Abfragen (ST_Simplify über ~370 Geometrien, ein
 * JSON.parse je Feature), sondern auch das erneute Serialisieren der
 * mehrere MB großen Antwort.
 */

const geoJsonFeatureCollectionSchema = z.object({
  type: z.literal('FeatureCollection'),
  features: z.array(z.unknown()),
})

const responseSchema = z.object({
  data: z.object({
    revision: z.string().nullable(),
    stations: geoJsonFeatureCollectionSchema,
    network: geoJsonFeatureCollectionSchema,
  }),
})

const getRoute = createRoute({
  method: 'get',
  path: '/v1/map',
  summary: 'Static Wiener Linien network (stops + line geometry) as GeoJSON.',
  responses: {
    200: {
      description: 'Map data.',
      content: { 'application/json': { schema: responseSchema } },
    },
    304: {
      description: "Not modified — matches the request's If-None-Match.",
    },
  },
})

function toEtag(revision: string | null): string | null {
  return revision ? `W/"${revision}"` : null
}

export function registerMapRoute(router: OpenAPIHono, db: Kysely<DB>, cache: RouteCache): void {
  router.openapi(getRoute, async (c) => {
    const revision = await getMapRevision(db)
    const etag = toEtag(revision)

    if (etag && matchesIfNoneMatch(c.req.header('If-None-Match'), etag)) {
      c.header('ETag', etag)
      c.header('Cache-Control', 'public, max-age=3600')
      c.header('Vary', 'Accept-Encoding', { append: true })
      return c.body(null, 304)
    }

    const body = await cachedGzipText(
      cache.client,
      {
        // Ohne Revision (noch kein statischer Import gelaufen) gibt es
        // nichts, woran ein Eintrag hinge — dann bewusst gar nicht cachen,
        // statt einen Key zu erfinden, den der erste Import nicht
        // ungültig machen könnte.
        namespace: null,
        key: `map:${revision ?? 'none'}`,
        ttlSeconds: revision === null ? 0 : cache.ttls.mapSeconds,
        maxValueBytes: cache.ttls.maxMapValueBytes,
      },
      async () => {
        const [stations, network] = await Promise.all([
          buildStationsGeoJson(db),
          buildNetworkGeoJson(db),
        ])
        return { data: { revision, stations, network } }
      },
    )

    if (etag) {
      c.header('ETag', etag)
    }
    c.header('Cache-Control', 'public, max-age=3600')

    // Bewusst c.body() statt c.json(): der Text ist bereits serialisiert
    // (aus dem Cache oder gerade erzeugt), ein erneutes JSON.stringify über
    // mehrere MB wäre reine Verschwendung.
    c.header('Content-Type', 'application/json; charset=UTF-8')
    return c.body(body, 200)
  })
}

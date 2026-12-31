// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createRoute, z } from '@hono/zod-openapi'
import type { OpenAPIHono } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'

import { listLines, listModes } from '../../modules/lines/lines-repository.js'
import { classifyLineMode } from '../../modules/lines/mode-classifier.js'
import {
  getMonitorLineRoute,
  normalizeMonitorLineName,
} from '../../modules/monitor/monitor-repository.js'
import type { MonitorLineRouteVariant } from '../../modules/monitor/monitor-repository.js'
import { CACHE_NAMESPACES } from '../../platform/cache/cache-key.js'
import { cachedJson } from '../../platform/cache/cached.js'
import type { RouteCache } from '../../platform/cache/cache-ttls.js'
import type { DB } from '../../platform/database/types.js'
import { AppError } from '../../platform/errors/app-error.js'
import { errorEnvelopeSchema } from './dto.js'

/**
 * Linienverlauf `GET /v1/lines/{line}/route` (früher `/v1/monitor/lines/{line}/route`,
 * ADR-0054): Haltestellenfolge je Richtung und Variante aus den statischen
 * WL-Daten (ADR-0038). Aus monitor.route.ts gelöst (Phase 4, S4); der
 * Deprecation-Alias bleibt dort registriert, damit die Reihenfolge im
 * OpenAPI-Dokument gleich bleibt.
 */

const lineRouteStopSchema = z.object({
  station_id: z.number().int(),
  name: z.string(),
  municipality: z.string(),
  order: z.number(),
  rbls: z.array(z.number()),
  platform_labels: z.array(z.string()),
  transfers: z.array(z.string()),
  lat: z.number(),
  lon: z.number(),
})

const lineRouteVariantSchema = z.object({
  id: z.string(),
  label: z.string().nullable().openapi({
    description: 'Display label "from → to" of this variant. Null when it has no stops.',
  }),
  ambiguous: z.boolean(),
  is_primary: z.boolean().openapi({
    description:
      "Derived display choice, not source data: the direction's primary variant (see the direction's `primary_basis`).",
  }),
  relation: z.enum(['primary', 'short', 'branch', 'other']).openapi({
    description:
      'Derived display classification from the stop sequence only, not source data (ADR-0038): `short` = a contiguous part of the primary variant, `branch` = shares at least two consecutive stops with it but leaves it, `other` = anything else (including one-stop and ambiguous variants). Makes no claim about the purpose of a trip (e.g. depot runs).',
  }),
  from: z.string().nullable(),
  to: z.string().nullable(),
  source_pattern_ids: z.array(z.string()).openapi({
    description:
      'Every source PatternID (fahrwegverlaeufe.csv) this variant represents, numerically sorted. Several ids = exact duplicates (same ordered station visits) shown once. Diagnostic; PatternID has no guaranteed meaning in the source.',
  }),
  stops: z.array(lineRouteStopSchema),
})

const lineRouteDirectionSchema = z.object({
  code: z.string(),
  label: z.string().nullable(),
  from: z.string().nullable(),
  to: z.string().nullable(),
  directed: z.boolean().openapi({
    description:
      'False only for the fallback of a line whose source data has no direction at all (one direction with code "").',
  }),
  primary_basis: z
    .enum([
      'lowest_pattern_id_mirrored',
      'lowest_pattern_id_unmirrored',
      'longest_variant_fallback',
    ])
    .nullable()
    .openapi({
      description:
        'How the primary variant was chosen — a heuristic, not source data (ADR-0038). `lowest_pattern_id_*`: the lowest numeric PatternID of the direction. PatternID has no guaranteed meaning in the source; "lowest PatternID = main route" is an empirically observed convention of the Wiener Linien data set (2026-09-27). `_mirrored`: plausibility check passed (the primaries of both directions have reversed end points and share ≥ 80 % of their stations) — this raises plausibility but does not prove the main route. `_unmirrored`: the check failed or does not apply. `longest_variant_fallback`: legacy data without PatternIDs. Null when the direction has no valid variant.',
    }),
  variants: z.array(lineRouteVariantSchema),
})

const lineRouteResponseSchema = z.object({
  data: z.object({
    line: z.object({
      name: z.string(),
      mode: z.string().nullable(),
      color: z.string().nullable(),
    }),
    directions: z.array(lineRouteDirectionSchema).openapi({
      description:
        'Explicit source directions only. A directionless source pattern is not a direction of its own when directed data exists — see `unassigned_variants`.',
    }),
    unassigned_variants: z.array(lineRouteVariantSchema).openapi({
      description:
        'Directionless source patterns of a line that also has directed ones (ADR-0038). Never assigned to a direction by guessing; `relation` is always `other` here.',
    }),
  }),
})

function toPublicRouteVariant(variant: MonitorLineRouteVariant) {
  return {
    id: variant.id,
    label: variant.label,
    ambiguous: variant.ambiguous,
    is_primary: variant.isPrimary,
    relation: variant.relation,
    from: variant.from,
    to: variant.to,
    source_pattern_ids: variant.sourcePatternIds,
    stops: variant.stops.map((stop) => ({
      station_id: stop.stationId,
      name: stop.name,
      municipality: stop.municipality,
      order: stop.order,
      rbls: stop.rbls,
      platform_labels: stop.platformLabels,
      transfers: stop.transfers,
      lat: stop.lat,
      lon: stop.lon,
    })),
  }
}

export const lineRouteRoute = createRoute({
  method: 'get',
  path: '/v1/lines/{line}/route',
  summary:
    'Ordered stop sequence for one Wiener Linien line, both directions, from the Abfahrtsmonitor static directory. No live departures or disruptions embedded — see docs/adr/0025-monitor-line-route.md.',
  request: { params: z.object({ line: z.string().min(1) }) },
  responses: {
    200: {
      description: 'The line, both directions, and their route variants.',
      content: { 'application/json': { schema: lineRouteResponseSchema } },
    },
    404: {
      description: 'No such line in the Abfahrtsmonitor static directory.',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
  },
})

/**
 * Resolves a line's mode/color from existing metadata, never hardcoded.
 * `lines.color` is currently unpopulated in practice (only ever written by
 * the map static-data import — see modules/lines/lines-repository.ts), so
 * `modes.color_default` is the color that actually exists today; `lines.color`
 * is still preferred if a future import ever populates it. A line that has
 * never appeared in a disruption may not have a `lines` row at all yet, so
 * this falls back to the same pure `classifyLineMode` the disruption-import
 * path already trusts for this exact purpose, rather than a second classifier.
 */
async function resolveLineModeAndColor(
  db: Kysely<DB>,
  lineName: string,
): Promise<{ mode: string | null; color: string | null }> {
  const lines = await listLines(db, { operatorSlug: 'wiener-linien', nameIn: [lineName] })
  const line = lines[0]
  if (line?.mode) {
    return { mode: line.mode.slug, color: line.color ?? line.mode.colorDefault }
  }

  const modes = await listModes(db)
  const modeId = classifyLineMode(lineName, modes)
  const mode = modes.find((m) => m.id === modeId) ?? null
  return { mode: mode?.slug ?? null, color: line?.color ?? mode?.colorDefault ?? null }
}

export function registerLineRouteRoute(
  router: OpenAPIHono,
  db: Kysely<DB>,
  cache: RouteCache,
): void {
  router.openapi(lineRouteRoute, async (c) => {
    const { line } = c.req.valid('param')
    const normalized = normalizeMonitorLineName(line)

    const body = await cachedJson(
      cache.client,
      {
        namespace: CACHE_NAMESPACES.monitor,
        // v2 omits redundant directionless copies of explicitly directed patterns.
        // v3 (ADR-0038): unassigned_variants, merged duplicates, primary/relation.
        key: `line-route:v3:${normalized}`,
        ttlSeconds: cache.ttls.referenceSeconds,
        maxValueBytes: cache.ttls.maxValueBytes,
      },
      async () => {
        const route = await getMonitorLineRoute(db, line)
        if (!route) {
          throw new AppError('not_found', 404, 'Line not found')
        }
        const { mode, color } = await resolveLineModeAndColor(db, route.lineName)

        return {
          data: {
            line: { name: route.lineName, mode, color },
            directions: route.directions.map((direction) => ({
              code: direction.code,
              label: direction.label,
              from: direction.from,
              to: direction.to,
              directed: direction.directed,
              primary_basis: direction.primaryBasis,
              variants: direction.variants.map(toPublicRouteVariant),
            })),
            unassigned_variants: route.unassignedVariants.map(toPublicRouteVariant),
          },
        }
      },
    )

    return c.json(body, 200)
  })
}

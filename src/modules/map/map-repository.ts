// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely } from 'kysely'

import type { DB } from '../../platform/database/types.js'

/**
 * Read-side GeoJSON generation for GET /v1/map — queries the static data
 * static-data-import already wrote (modules/stops/stops-repository.ts,
 * modules/lines/lines-repository.ts's upsertLineGeometry), never computes
 * geometry itself.
 *
 * Precision/simplification tuned for a citywide overview map, not
 * survey-grade accuracy: `ST_AsGeoJSON(..., 5)` rounds to 5 decimal digits
 * (~1.1m), and line geometries additionally go through
 * `ST_Simplify(geom, 0.0001)` (~11m tolerance at Vienna's latitude) before
 * that — the raw WFS line paths carry far more vertices than this app ever
 * renders at (max zoom is bounded by flyTo-to-a-single-line, never
 * building-level detail). Measured effect: /v1/map's dominant cost is the
 * ~370 line geometries (7MB of the ~8.4MB response), not the ~10k station
 * points — simplification targets that.
 */

export interface GeoJsonFeatureCollection {
  type: 'FeatureCollection'
  features: unknown[]
}

/**
 * Greater-Vienna bounding box (city limits + ~40km buffer), SRID 4326.
 * The /v1/map response is a "Wien"-scoped disruption map, not a national
 * network browser — without this clip, WL regional bus routes crossing
 * just past the city border and any long-distance rail geometry that
 * happens to have geom populated render as a confusing sprawl far outside
 * Vienna (found via a real screenshot during Karte redesign work). Buffer
 * width chosen to comfortably keep WL's own near-border routes while
 * excluding true intercity/national lines.
 */
const VIENNA_BBOX = { minLon: 15.9, minLat: 47.9, maxLon: 16.9, maxLat: 48.5 } as const

const withinViennaBbox = sql<boolean>`ST_Intersects(geom, ST_MakeEnvelope(${VIENNA_BBOX.minLon}, ${VIENNA_BBOX.minLat}, ${VIENNA_BBOX.maxLon}, ${VIENNA_BBOX.maxLat}, 4326))`

export async function getMapRevision(db: Kysely<DB>): Promise<string | null> {
  const row = await db.selectFrom('map_state').select('revision').executeTakeFirst()
  return row?.revision ?? null
}

export async function buildStationsGeoJson(db: Kysely<DB>): Promise<GeoJsonFeatureCollection> {
  const rows = await db
    .selectFrom('stops')
    .select(['id', 'name', 'short_name', sql<string>`ST_AsGeoJSON(geom, 5)`.as('geometry_json')])
    .where('deleted', '=', false)
    .where(withinViennaBbox)
    .orderBy('id')
    .execute()

  const features = rows.map((row) => ({
    type: 'Feature' as const,
    id: row.id,
    geometry: JSON.parse(row.geometry_json) as unknown,
    properties: { stop_id: row.id, name: row.name, short_name: row.short_name },
  }))

  return { type: 'FeatureCollection', features }
}

export async function buildNetworkGeoJson(db: Kysely<DB>): Promise<GeoJsonFeatureCollection> {
  const rows = await db
    .selectFrom('lines')
    .leftJoin('modes', 'modes.id', 'lines.mode_id')
    .select([
      'lines.id as id',
      'lines.name as name',
      'lines.color as color',
      'modes.slug as mode_slug',
      'modes.color_default as mode_color_default',
      sql<string>`ST_AsGeoJSON(ST_Simplify(lines.geom, 0.0001), 5)`.as('geometry_json'),
    ])
    .where('lines.geom', 'is not', null)
    .where('lines.deleted', '=', false)
    .where(withinViennaBbox)
    .orderBy('lines.id')
    .execute()

  const features = rows.map((row) => ({
    type: 'Feature' as const,
    id: row.id,
    geometry: JSON.parse(row.geometry_json) as unknown,
    properties: {
      line_id: row.id,
      name: row.name,
      mode: row.mode_slug,
      color: row.color ?? row.mode_color_default,
    },
  }))

  return { type: 'FeatureCollection', features }
}

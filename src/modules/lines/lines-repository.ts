// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely, Transaction } from 'kysely'

import type { DB } from '../../platform/database/types.js'
import type { ModeRef, OperatorRef } from '../shared/reference-dtos.js'

/**
 * Full mode row, including the internal `wl_name_pattern` used by
 * mode-classifier.ts — never exposed via the API (/v1/line-types excludes `wl_name`). Use
 * toModeRef() to get the public-safe shape.
 */
export interface ModeRow {
  id: number
  slug: string
  labelDe: string
  labelEn: string | null
  colorDefault: string | null
  sortOrder: number
  namePattern: string | null
}

export function toModeRef(mode: ModeRow): ModeRef {
  return { id: mode.id, slug: mode.slug, label: mode.labelDe, colorDefault: mode.colorDefault }
}

/** Ordered by sort_order — the order mode-classifier.ts should try patterns in. */
export async function listModes(db: Kysely<DB>): Promise<ModeRow[]> {
  const rows = await db.selectFrom('modes').selectAll().orderBy('sort_order').execute()
  return rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    labelDe: row.label_de,
    labelEn: row.label_en,
    colorDefault: row.color_default,
    sortOrder: row.sort_order,
    namePattern: row.wl_name_pattern,
  }))
}

/**
 * Creates a line by (operator, name) if it doesn't exist yet, or updates
 * its mode classification if it does — idempotent, since mode
 * classification is a pure deterministic function of the name (see
 * mode-classifier.ts). This is how `lines` gets populated in Phase 2 (no
 * static-data import yet — see docs/ROADMAP.md scope note): every
 * disruption import auto-vivifies the lines it references.
 *
 * @returns the line's internal id
 */
export async function upsertLineByName(
  db: Kysely<DB>,
  operatorId: number,
  name: string,
  modeId: number | null,
): Promise<number> {
  const row = await db
    .insertInto('lines')
    .values({ operator_id: operatorId, name, mode_id: modeId, color: null })
    .onConflict((oc) => oc.columns(['operator_id', 'name']).doUpdateSet({ mode_id: modeId }))
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

/**
 * Sets a line's network geometry (Phase 5, module 3 — see
 * docs/adr/0011-static-data-scope-and-map-endpoint.md). `paths` is one
 * [lon,lat] coordinate list per source geometry feature naming this line
 * — persisted as a single MultiLineString, PostGIS-native (no manual
 * segment/point dedup graph, unlike legacy's non-spatial schema). Only
 * ever called by the static-data import job; real-time disruption
 * imports never touch `geom` (upsertLineByName above leaves it alone).
 */
export async function upsertLineGeometry(
  db: Kysely<DB> | Transaction<DB>,
  lineId: number,
  paths: [number, number][][],
): Promise<void> {
  const geoJson = JSON.stringify({ type: 'MultiLineString', coordinates: paths })
  await db
    .updateTable('lines')
    .set({ geom: sql`ST_GeomFromGeoJSON(${geoJson})` })
    .where('id', '=', lineId)
    .execute()
}

/**
 * Whether GET /v1/monitor/lines/{name}/route would answer for `lines.name` —
 * the same visibility rules as monitor-repository.ts#routeRowsQuery (platform
 * and station not deleted, station not hidden) and the same case-insensitive
 * name match. Correlated on `lines`, so the query using it must select from
 * that table. A line can be listed without a route: `listLines` below also
 * accepts soft-deleted platforms, which is how the S-Bahn lines stay
 * available as a disruption filter although they have no stop sequence.
 */
export const LINE_HAS_ROUTE = sql<boolean>`exists (
  select 1
  from monitor_platforms
  -- region-guard: über monitor_platforms, nur Wiener Linien
  inner join monitor_stations on monitor_stations.id = monitor_platforms.station_id
  where upper(monitor_platforms.line_name) = upper(trim(lines.name))
    and monitor_platforms.deleted = false
    and monitor_stations.deleted = false
    and monitor_stations.manually_hidden = false
)`

export interface LineRow {
  id: number
  name: string
  color: string | null
  deleted: boolean
  /** See LINE_HAS_ROUTE. */
  hasRoute: boolean
  operator: OperatorRef
  mode: ModeRef | null
}

export interface ListLinesFilter {
  operatorSlug?: string
  modeSlug?: string
  /** Restricts to these exact line names — e.g. the Abfahrtsmonitor resolving a station's platform line names to line ids (see api/v1/monitor.route.ts). Empty array matches nothing, distinct from omitting the filter entirely. */
  nameIn?: string[]
  /** Default false, matching the API's `deleted` filter. */
  includeDeleted?: boolean
}

export async function listLines(db: Kysely<DB>, filter: ListLinesFilter = {}): Promise<LineRow[]> {
  let query = db
    .selectFrom('lines')
    .innerJoin('operators', 'operators.id', 'lines.operator_id')
    .leftJoin('modes', 'modes.id', 'lines.mode_id')
    // `lines` auto-vivifies from disruption imports alone (upsertLineByName
    // above) — a stray/reused raw feed name (a specific train number like
    // "RJ 263", a one-off replacement-service code) gets its own permanent
    // row exactly like a real line, and `replaceImpacts` deleting/reinserting
    // disruption_impacts on every update can even orphan it entirely. WL's
    // own Abfahrtsmonitor static directory (monitor_platforms, sourced from
    // steige.csv) is the one signal that's true only for lines actually
    // published on a real-time board: verified empirically (RJ 263, WB
    // 14813, SEV WLB, VAB 1 all 404 on GET /v1/monitor/lines/{name}/route;
    // U4/S80/25A all 200 with real stops) — the same data this EXISTS check
    // draws on, no new import/table needed.
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('monitor_platforms')
          .select(sql`1`.as('present'))
          .whereRef('monitor_platforms.line_name', '=', 'lines.name'),
      ),
    )
    .select([
      'lines.id as id',
      'lines.name as name',
      'lines.color as color',
      'lines.deleted as deleted',
      'operators.id as operator_id',
      'operators.slug as operator_slug',
      'operators.name as operator_name',
      'modes.id as mode_id',
      'modes.slug as mode_slug',
      'modes.label_de as mode_label_de',
      'modes.color_default as mode_color_default',
    ])
    .select(LINE_HAS_ROUTE.as('has_route'))
    .orderBy('lines.name')

  if (!filter.includeDeleted) {
    query = query.where('lines.deleted', '=', false)
  }
  if (filter.operatorSlug) {
    query = query.where('operators.slug', '=', filter.operatorSlug)
  }
  if (filter.modeSlug) {
    query = query.where('modes.slug', '=', filter.modeSlug)
  }
  if (filter.nameIn !== undefined) {
    query =
      filter.nameIn.length > 0
        ? query.where('lines.name', 'in', filter.nameIn)
        : query.where(sql<boolean>`false`)
  }

  const rows = await query.execute()

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    color: row.color,
    deleted: row.deleted,
    hasRoute: row.has_route,
    operator: { id: row.operator_id, slug: row.operator_slug, name: row.operator_name },
    mode:
      row.mode_id !== null
        ? {
            id: row.mode_id,
            slug: row.mode_slug!,
            label: row.mode_label_de!,
            colorDefault: row.mode_color_default,
          }
        : null,
  }))
}

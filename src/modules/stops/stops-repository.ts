// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely, Transaction } from 'kysely'

import type { DB } from '../../platform/database/types.js'

/**
 * Persistence for static-data stops (Phase 5, module 3 — see
 * docs/adr/0011-static-data-scope-and-map-endpoint.md). PostGIS-native:
 * geometry is always written via `ST_GeomFromGeoJSON`, never a plain
 * lat/lon column pair — a deliberate departure from legacy's `station`
 * table (see the legacy schema).
 */

export interface UpsertStopInput {
  externalId: string
  name: string
  shortName: string | null
  lat: number
  lon: number
}

function pointGeoJson(lat: number, lon: number): string {
  return JSON.stringify({ type: 'Point', coordinates: [lon, lat] })
}

/**
 * Insert-or-update a stop keyed by `external_id` (WFS OBJECTID — never the
 * name, which is not guaranteed unique). Un-deletes a previously retired
 * stop that reappears in a later import, which is why the import still
 * routes genuinely new stops through here rather than a plain INSERT.
 *
 * Note the id is NOT stable across upstream dataset reloads (ADR-0011's
 * Nachtraege) — identity is resolved by modules/stops/stop-reconciliation.ts
 * before anything reaches this function.
 */
export async function upsertStop(
  db: Kysely<DB> | Transaction<DB>,
  input: UpsertStopInput,
): Promise<number> {
  const geoJson = pointGeoJson(input.lat, input.lon)

  const row = await db
    .insertInto('stops')
    .values({
      external_id: input.externalId,
      name: input.name,
      short_name: input.shortName,
      geom: sql`ST_GeomFromGeoJSON(${geoJson})`,
      deleted: false,
    })
    .onConflict((oc) =>
      oc.column('external_id').doUpdateSet({
        name: input.name,
        short_name: input.shortName,
        geom: sql`ST_GeomFromGeoJSON(${geoJson})`,
        deleted: false,
      }),
    )
    .returning('id')
    .executeTakeFirstOrThrow()

  return row.id
}

export interface ActiveStopSnapshotRow {
  id: number
  externalId: string
  name: string
  lat: number
  lon: number
}

/**
 * Active (non-deleted) stops with their name and coordinates — the
 * pre-import baseline for deletion-guarded retirement AND the input to
 * modules/stops/stop-reconciliation.ts's matching (WFS `OBJECTID` turned
 * out not to be stable across upstream `OEFFHALTESTOGD` dataset reloads —
 * the same physical stop reappears under a new `OBJECTID`; see ADR-0011's
 * Nachtraege). `name` is included because that reconciliation now keys
 * pass 2 on (coordinate, name), not coordinate alone — a live fetch found
 * 44.7% of all stops sit on a coordinate shared by more than one row (see
 * stop-reconciliation.ts's reconciliationKey() doc comment). Ordered by
 * `id` so the FIFO pairing within a shared-coordinate cluster is
 * deterministic across runs rather than depending on Postgres' incidental
 * scan order.
 */
export async function listActiveStopsSnapshot(
  db: Kysely<DB> | Transaction<DB>,
): Promise<ActiveStopSnapshotRow[]> {
  const rows = await db
    .selectFrom('stops')
    .select([
      'id',
      'external_id',
      'name',
      sql<number>`ST_Y(geom)`.as('lat'),
      sql<number>`ST_X(geom)`.as('lon'),
    ])
    .where('deleted', '=', false)
    .orderBy('id')
    .execute()
  return rows.map((row) => ({
    id: row.id,
    externalId: row.external_id,
    name: row.name,
    lat: row.lat,
    lon: row.lon,
  }))
}

/**
 * Writes an incoming stop onto a row the reconciliation plan already
 * resolved (see modules/stops/stop-reconciliation.ts), addressing it by
 * internal `id` rather than by `external_id` — the incoming id may be one
 * another row still holds at this point, which is what
 * `vacateStopExternalIds` below clears first. Refreshes name/short_name/
 * geom and un-retires the row if needed.
 */
export async function updateStopIdentity(
  db: Kysely<DB> | Transaction<DB>,
  id: number,
  input: UpsertStopInput,
): Promise<void> {
  const geoJson = pointGeoJson(input.lat, input.lon)
  await db
    .updateTable('stops')
    .set({
      external_id: input.externalId,
      name: input.name,
      short_name: input.shortName,
      geom: sql`ST_GeomFromGeoJSON(${geoJson})`,
      deleted: false,
    })
    .where('id', '=', id)
    .execute()
}

/**
 * Releases `external_id`s that matched rows are about to take over, by
 * parking the current holder on a sentinel value.
 *
 * `stops.external_id` is UNIQUE, so a reissue that permutes ids (row A
 * takes the id row B still holds) would violate the constraint mid-
 * transaction and abort the entire import. A deferrable constraint is not
 * an option: Postgres' unique-index inference for `ON CONFLICT` skips
 * deferrable constraints, which would break `upsertStop` above. The
 * sentinel carries the row id, so it is unique by construction and can
 * never collide with a numeric WFS `OBJECTID`.
 *
 * This intentionally scans retired rows too — a soft-deleted row (absent
 * from `listActiveStopsSnapshot`) can still hold an id a matched row now
 * needs. A row that ends up keeping the sentinel is one no incoming stop
 * claimed; it is retired in the same run, never reappears in a later
 * snapshot, and `stops.external_id` is not part of any public API contract
 * (modules/map/map-repository.ts exposes the internal id).
 */
export async function vacateStopExternalIds(
  db: Kysely<DB> | Transaction<DB>,
  externalIds: string[],
): Promise<void> {
  if (externalIds.length === 0) {
    return
  }
  await db
    .updateTable('stops')
    .set({ external_id: sql<string>`'__vacated__:' || id` })
    .where('external_id', 'in', externalIds)
    .execute()
}

/**
 * Binds the whole list as a single array parameter (`= ANY($1::int[])`)
 * instead of one parameter per id: some connection poolers reject a bind
 * message with many thousand parameters, and a large cleanup run can hold
 * that many ids.
 */
export async function markStopsDeleted(
  db: Kysely<DB> | Transaction<DB>,
  ids: number[],
): Promise<void> {
  if (ids.length === 0) {
    return
  }
  await db
    .updateTable('stops')
    .set({ deleted: true })
    .where(sql<boolean>`id = any(${ids}::int[])`)
    .execute()
}

/** Replaces a stop's line associations wholesale — small counts, simplest correct approach (same pattern as modules/disruptions/disruptions-repository.ts's replaceImpacts). */
export async function replaceStopLines(
  db: Kysely<DB> | Transaction<DB>,
  stopId: number,
  lineIds: number[],
): Promise<void> {
  await db.deleteFrom('stop_lines').where('stop_id', '=', stopId).execute()
  if (lineIds.length === 0) {
    return
  }
  await db
    .insertInto('stop_lines')
    .values(lineIds.map((lineId) => ({ stop_id: stopId, line_id: lineId })))
    .onConflict((oc) => oc.doNothing())
    .execute()
}

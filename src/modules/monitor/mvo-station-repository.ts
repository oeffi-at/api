// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely, Transaction } from 'kysely'

import type { DB } from '../../platform/database/types.js'
import { WIEN_REGION } from './monitor-repository.js'

/**
 * Writes the MVO station register into `monitor_stations` (ADR-0057, Task
 * 4c). One table, two sources: a station Wiener Linien already has keeps its
 * row (name, position, visibility) and only gains the DHID and the federal
 * state as a further region. Everything else becomes a row with source `mvo`.
 */

export const MVO_STATION_SOURCE = 'mvo'

export interface MvoStationWrite {
  diva: number
  dhid: string
  name: string
  municipality: string
  lat: number
  lon: number
  /** Slug from `regions`, found by the DHID prefix. */
  region: string
}

type Db = Kysely<DB> | Transaction<DB>

/** `at:46` → `steiermark`. */
export async function loadRegionsByDhidPrefix(db: Db): Promise<Map<string, string>> {
  const rows = await db.selectFrom('regions').select(['slug', 'dhid_prefix']).execute()
  return new Map(rows.map((row) => [row.dhid_prefix, row.slug]))
}

/**
 * Writes one batch. Region `wien` is never set from here: the Vienna pages
 * show what the Wiener Linien directory has, and MVO-only stops in Vienna
 * (regional buses) get their own place later (ADR-0057).
 */
export async function writeMvoStations(
  db: Db,
  stations: readonly MvoStationWrite[],
): Promise<void> {
  if (stations.length === 0) return

  const ids = stations.map((s) => s.diva)
  const dhids = stations.map((s) => s.dhid)
  // A DHID is unique: a row still holding one that now belongs to another
  // station (renumbered DIVA, corrected file) gives it up first.
  await sql`
    UPDATE monitor_stations AS m
    SET dhid = NULL
    FROM unnest(${ids}::int[], ${dhids}::text[]) AS v(id, dhid)
    WHERE m.dhid = v.dhid AND m.id <> v.id
  `.execute(db)

  await db
    .insertInto('monitor_stations')
    .values(
      stations.map((s) => ({
        id: s.diva,
        diva: s.diva,
        name: s.name,
        municipality: s.municipality,
        lat: s.lat,
        lon: s.lon,
        dhid: s.dhid,
        source: MVO_STATION_SOURCE,
        deleted: false,
      })),
    )
    .onConflict((oc) =>
      oc
        .column('id')
        .doUpdateSet((eb) => ({
          diva: eb.ref('excluded.diva'),
          name: eb.ref('excluded.name'),
          municipality: eb.ref('excluded.municipality'),
          lat: eb.ref('excluded.lat'),
          lon: eb.ref('excluded.lon'),
          dhid: eb.ref('excluded.dhid'),
          deleted: false,
        }))
        // A Wiener Linien row stays as it is (below it only gains the DHID).
        .where('monitor_stations.source', '=', MVO_STATION_SOURCE),
    )
    .execute()

  await sql`
    UPDATE monitor_stations AS m
    SET dhid = v.dhid
    FROM unnest(${ids}::int[], ${dhids}::text[]) AS v(id, dhid)
    WHERE m.id = v.id
      AND m.source <> ${MVO_STATION_SOURCE}
      AND m.dhid IS DISTINCT FROM v.dhid
  `.execute(db)

  // The federal state may change with a corrected DHID: replace every
  // region but wien, which only the Wiener Linien import sets.
  await sql`
    DELETE FROM station_regions
    WHERE station_id = any(${ids}::int[]) AND region <> ${WIEN_REGION}
  `.execute(db)
  const regions = stations
    .filter((s) => s.region !== WIEN_REGION)
    .map((s) => ({ station_id: s.diva, region: s.region }))
  if (regions.length > 0) {
    await db
      .insertInto('station_regions')
      .values(regions)
      .onConflict((oc) => oc.doNothing())
      .execute()
  }
}

/**
 * Takes what the MVO import added to rows of other sources (DHID, federal
 * states) off every such row not in `keepIds`; with `null` off all of them.
 * Region `wien` stays: the Wiener Linien import sets it.
 */
export async function detachMvoDataFromOtherStations(
  db: Db,
  keepIds: readonly number[] | null,
): Promise<void> {
  const keep = keepIds ?? []
  await sql`
    DELETE FROM station_regions AS r
    USING monitor_stations AS m
    WHERE r.station_id = m.id
      AND m.source <> ${MVO_STATION_SOURCE}
      AND r.region <> ${WIEN_REGION}
      AND NOT (m.id = any(${keep}::int[]))
  `.execute(db)
  await sql`
    UPDATE monitor_stations
    SET dhid = NULL
    WHERE source <> ${MVO_STATION_SOURCE}
      AND dhid IS NOT NULL
      AND NOT (id = any(${keep}::int[]))
  `.execute(db)
}

/**
 * Retires MVO stations missing from a new file. Only rows that are still
 * MVO's: a row the Wiener Linien import took over meanwhile stays.
 */
export async function retireMvoStations(db: Db, ids: readonly number[]): Promise<void> {
  if (ids.length === 0) return
  await db
    .updateTable('monitor_stations')
    .set({ deleted: true })
    .where(sql<boolean>`id = any(${ids}::int[])`)
    .where('source', '=', MVO_STATION_SOURCE)
    .execute()
}

/**
 * Licence rule L1: data past its age limit is no longer shown at all, and
 * what it added to Wiener Linien rows is taken off again.
 */
export async function hideAllMvoStations(db: Db): Promise<number> {
  const result = await db
    .updateTable('monitor_stations')
    .set({ deleted: true })
    .where('source', '=', MVO_STATION_SOURCE)
    .where('deleted', '=', false)
    .executeTakeFirst()
  await detachMvoDataFromOtherStations(db, null)
  return Number(result.numUpdatedRows)
}

export interface StoredMvoVersion {
  year: string
  versionId: string
  versionCreated: Date
  /** Stations the import wrote from this version. */
  stationCount: number
}

export async function loadMvoVersion(db: Db, dataSetId: string): Promise<StoredMvoVersion | null> {
  const row = await db
    .selectFrom('mvo_data_set_versions')
    .select(['year', 'version_id', 'version_created', 'station_count'])
    .where('data_set_id', '=', dataSetId)
    .executeTakeFirst()
  if (!row) return null
  return {
    year: row.year,
    versionId: row.version_id,
    versionCreated: new Date(row.version_created),
    stationCount: row.station_count,
  }
}

export async function storeMvoVersion(
  db: Db,
  dataSetId: string,
  version: StoredMvoVersion,
): Promise<void> {
  await db
    .insertInto('mvo_data_set_versions')
    .values({
      data_set_id: dataSetId,
      year: version.year,
      version_id: version.versionId,
      version_created: version.versionCreated,
      station_count: version.stationCount,
      imported_at: new Date(),
    })
    .onConflict((oc) =>
      oc.column('data_set_id').doUpdateSet({
        year: version.year,
        version_id: version.versionId,
        version_created: version.versionCreated,
        station_count: version.stationCount,
        imported_at: new Date(),
      }),
    )
    .execute()
}

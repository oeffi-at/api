import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * "Spätere Phasen" — Abfahrtsmonitor (see ADR-0013, explicitly
 * commissioned by the user 2026-08-17, scoped to Wiener Linien only —
 * ÖBB/other operators don't expose a comparable real-time API). See
 * docs/adr/0013-monitor-stop-identity.md for why this is a deliberately
 * separate schema from the existing `stops`/`stop_lines` tables (Phase 5,
 * module 3) rather than a merge or extension of them.
 *
 * Source: three real, live-verified Wiener Linien Open Data CSVs
 * (`data.wien.gv.at/csv/wienerlinien-ogd-{haltestellen,steige,linien}.csv`)
 * — `steige.csv` ("Steige" = platforms) is the row-per-platform table that
 * actually carries `RBL_NUMMER`, the id Wiener Linien's real-time monitor
 * API (`ogd_realtime/monitor?rbl=...`) requires; `FK_HALTESTELLEN_ID`
 * correlates each platform to `haltestellen.csv`'s own `HALTESTELLEN_ID`
 * (a third, WL-specific identity, distinct from both the existing `stops`
 * table's WFS `OBJECTID` and `steige.csv`'s own `STEIG_ID`). `linien.csv`
 * is only used at import time to resolve `FK_LINIEN_ID` to a line name
 * (denormalized onto `monitor_platforms.line_name` below) — the existing
 * `lines` table (Phase 2, keyed by operator_id+name) already serves the
 * disruptions/map use case; no need for a second persisted lines table
 * just to carry a display name through.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE monitor_stations (
      id integer PRIMARY KEY,
      diva integer NOT NULL,
      name text NOT NULL,
      municipality text NOT NULL,
      lat double precision NOT NULL,
      lon double precision NOT NULL,
      deleted boolean NOT NULL DEFAULT false
    )
  `.execute(db)
  await sql`CREATE INDEX monitor_stations_name_idx ON monitor_stations (name)`.execute(db)
  await sql`CREATE INDEX monitor_stations_deleted_idx ON monitor_stations (deleted)`.execute(db)

  await sql`
    CREATE TABLE monitor_platforms (
      id integer PRIMARY KEY,
      station_id integer NOT NULL REFERENCES monitor_stations(id) ON DELETE CASCADE,
      rbl integer NOT NULL,
      line_name text NOT NULL,
      direction text NOT NULL,
      sort_order integer NOT NULL,
      platform_label text,
      lat double precision NOT NULL,
      lon double precision NOT NULL,
      deleted boolean NOT NULL DEFAULT false
    )
  `.execute(db)
  await sql`CREATE INDEX monitor_platforms_station_id_idx ON monitor_platforms (station_id)`.execute(
    db,
  )
  await sql`CREATE INDEX monitor_platforms_rbl_idx ON monitor_platforms (rbl)`.execute(db)
  await sql`CREATE INDEX monitor_platforms_deleted_idx ON monitor_platforms (deleted)`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS monitor_platforms`.execute(db)
  await sql`DROP TABLE IF EXISTS monitor_stations`.execute(db)
}

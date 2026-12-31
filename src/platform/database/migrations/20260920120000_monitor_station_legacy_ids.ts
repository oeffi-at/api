import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * Keeps the pre-ADR-0033 HALTESTELLEN_ID -> DIVA relationship independently
 * from the soft-deleted historic monitor_stations rows.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE monitor_station_legacy_ids (
      legacy_id integer PRIMARY KEY,
      diva integer NOT NULL
    )
  `.execute(db)

  await sql`
    INSERT INTO monitor_station_legacy_ids (legacy_id, diva)
    SELECT id, diva
    FROM monitor_stations
    WHERE id <> diva
    ON CONFLICT (legacy_id) DO NOTHING
  `.execute(db)

  await sql`CREATE INDEX monitor_station_legacy_ids_diva_idx ON monitor_station_legacy_ids (diva)`.execute(
    db,
  )
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS monitor_station_legacy_ids`.execute(db)
}

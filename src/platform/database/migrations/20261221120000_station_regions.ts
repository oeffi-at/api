import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * ADR-0057 (MVO-Daten für Österreich), Task 4a: regions and the source of a
 * station, invisible from the outside.
 *
 * - `regions`: the nine federal states (Bundesländer). `dhid_prefix` is the
 *   region part of an Austrian DHID (`at:46:3040` → Steiermark), which is how
 *   the MVO station register (dataset 46) places a station.
 * - `station_regions`: n:m, because a station can belong to several regions:
 *   the Badner-Bahn stations in Lower Austria stay part of `wien` (they are on
 *   the Vienna pages today) and later also get `niederoesterreich`.
 * - `monitor_stations.source`: who owns the row. Every existing row comes from
 *   the Wiener Linien import. `dhid` is filled by the MVO station import
 *   (Task 4c); the Wiener Linien dataset has none.
 *
 * Every existing station is assigned to `wien`, so no answer changes.
 */
const REGIONS: ReadonlyArray<readonly [slug: string, name: string, dhidPrefix: string]> = [
  ['burgenland', 'Burgenland', 'at:41'],
  ['kaernten', 'Kärnten', 'at:42'],
  ['niederoesterreich', 'Niederösterreich', 'at:43'],
  ['oberoesterreich', 'Oberösterreich', 'at:44'],
  ['salzburg', 'Salzburg', 'at:45'],
  ['steiermark', 'Steiermark', 'at:46'],
  ['tirol', 'Tirol', 'at:47'],
  ['vorarlberg', 'Vorarlberg', 'at:48'],
  ['wien', 'Wien', 'at:49'],
]

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE regions (
      slug text PRIMARY KEY,
      name text NOT NULL,
      dhid_prefix text NOT NULL UNIQUE
    )
  `.execute(db)
  for (const [slug, name, dhidPrefix] of REGIONS) {
    await sql`
      INSERT INTO regions (slug, name, dhid_prefix) VALUES (${slug}, ${name}, ${dhidPrefix})
    `.execute(db)
  }

  await sql`
    ALTER TABLE monitor_stations
    ADD COLUMN source text NOT NULL DEFAULT 'wiener_linien',
    ADD COLUMN dhid text
  `.execute(db)
  await sql`CREATE INDEX monitor_stations_source_idx ON monitor_stations (source)`.execute(db)
  await sql`CREATE UNIQUE INDEX monitor_stations_dhid_idx ON monitor_stations (dhid)`.execute(db)

  await sql`
    CREATE TABLE station_regions (
      station_id integer NOT NULL REFERENCES monitor_stations(id) ON DELETE CASCADE,
      region text NOT NULL REFERENCES regions(slug),
      PRIMARY KEY (station_id, region)
    )
  `.execute(db)
  await sql`CREATE INDEX station_regions_region_idx ON station_regions (region)`.execute(db)

  await sql`
    INSERT INTO station_regions (station_id, region)
    SELECT id, 'wien' FROM monitor_stations
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Without the column, stations of another source would pass for Wiener
  // Linien rows and the Vienna pages would show all of Austria.
  const foreign = await sql<{ count: string }>`
    SELECT count(*) AS count FROM monitor_stations WHERE source <> 'wiener_linien'
  `.execute(db)
  if (Number(foreign.rows[0]?.count ?? 0) > 0) {
    throw new Error(
      'monitor_stations holds stations of other sources; remove them before rolling back',
    )
  }
  await sql`DROP TABLE station_regions`.execute(db)
  await sql`DROP INDEX monitor_stations_dhid_idx`.execute(db)
  await sql`DROP INDEX monitor_stations_source_idx`.execute(db)
  await sql`ALTER TABLE monitor_stations DROP COLUMN dhid, DROP COLUMN source`.execute(db)
  await sql`DROP TABLE regions`.execute(db)
}

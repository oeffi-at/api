import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * Phase 5, module 3 (PostGIS und Karte — original rebuild plan,
 * Phase 5). Adds the schema for static Wiener-Linien stop/line-geometry data
 * (see docs/adr/0011-static-data-scope-and-map-endpoint.md for the full
 * design rationale — a deliberately simpler, PostGIS-native replacement
 * for legacy's non-spatial segment/point dedup graph, see
 * the legacy system's scripts/import_static_data.php).
 *
 * `lines` already exists (Phase 2) — this migration only adds a `geom`
 * column to it, keyed by the same (operator_id, name) identity every
 * real-time disruption import already auto-vivifies via
 * modules/lines/lines-repository.ts's upsertLineByName(). No parallel
 * "static line" table.
 *
 * `map_state` is a deliberate one-row "singleton" table (the `CHECK (id)`
 * constraint on a `boolean PRIMARY KEY` only ever allows a single `true`
 * row) — holds the current map GeoJSON's content-hash revision, computed
 * once at import time (not per request), used for GET /v1/map's ETag and
 * GET /v1/context's `map_revision` field.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE lines ADD COLUMN geom geometry(MultiLineString, 4326)`.execute(db)
  await sql`CREATE INDEX lines_geom_idx ON lines USING GIST (geom)`.execute(db)

  await sql`
    CREATE TABLE stops (
      id serial PRIMARY KEY,
      external_id text NOT NULL UNIQUE,
      name text NOT NULL,
      short_name text,
      geom geometry(Point, 4326) NOT NULL,
      deleted boolean NOT NULL DEFAULT false
    )
  `.execute(db)
  await sql`CREATE INDEX stops_geom_idx ON stops USING GIST (geom)`.execute(db)
  await sql`CREATE INDEX stops_deleted_idx ON stops (deleted)`.execute(db)

  await sql`
    CREATE TABLE stop_lines (
      stop_id integer NOT NULL REFERENCES stops(id) ON DELETE CASCADE,
      line_id integer NOT NULL REFERENCES lines(id) ON DELETE CASCADE,
      PRIMARY KEY (stop_id, line_id)
    )
  `.execute(db)
  await sql`CREATE INDEX stop_lines_line_id_idx ON stop_lines (line_id)`.execute(db)

  await sql`
    CREATE TABLE map_state (
      id boolean PRIMARY KEY DEFAULT true,
      revision text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT map_state_singleton CHECK (id)
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS map_state`.execute(db)
  await sql`DROP TABLE IF EXISTS stop_lines`.execute(db)
  await sql`DROP TABLE IF EXISTS stops`.execute(db)
  await sql`ALTER TABLE lines DROP COLUMN IF EXISTS geom`.execute(db)
}

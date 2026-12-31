import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * Phase 5, module 2 (GeoSphere-Wetter — original rebuild plan, Phase 5).
 * Port of legacy's `weather_cache` table: one
 * row per station, holding the last successful reading plus the current
 * ok/stale/error status — never a growing history (see the rebuild plan's
 * "Wetterdaten sollen nicht zu einer unkontrollierten
 * Wetterhistorien-Datenbank wachsen").
 *
 * `providers` already anticipates a 'weather_provider' kind (see the CHECK
 * constraint added by 20260816130000_wiener_linien_core_schema.ts) — this
 * migration is the first to actually use it. No `operators` row: weather
 * is a WeatherProvider capability, not a transit operator (rebuild plan:
 * "GeoSphere wird als Weather-Provider behandelt und nicht als
 * Transit-Provider").
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE weather_cache (
      station text PRIMARY KEY,
      temperature_c double precision,
      observed_at timestamptz,
      fetched_at timestamptz NOT NULL DEFAULT now(),
      status text NOT NULL CHECK (status IN ('ok', 'stale', 'error')),
      message text
    )
  `.execute(db)

  await sql`
    INSERT INTO providers (id, display_name, kind, capabilities, active)
    VALUES ('geosphere', 'GeoSphere Austria', 'weather_provider', ARRAY['WeatherProvider'], true)
    ON CONFLICT (id) DO NOTHING
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS weather_cache`.execute(db)
  await sql`DELETE FROM providers WHERE id = 'geosphere'`.execute(db)
}

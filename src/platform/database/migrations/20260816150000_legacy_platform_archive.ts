import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * Phase 3 (Historie und selektive Datenmigration): a dormant, verbatim
 * archive of the legacy `traffic_info_platform` fan-out (Störung↔Bahnsteig/
 * RBL) at the disruption grain. No FK to
 * `wl_platform` (that table isn't migrated) and no interpretation — the
 * canonical `disruption_impacts` table has no station-level concept
 * (`stop_id`/`precision='stop'`) until Phase 5's static-data import (ADR-0004,
 * see the Phase 2 scope decision in ROADMAP.md). This table only holds the
 * raw legacy platform ids so that Phase 5 can later resolve them against real
 * station data without a second historical migration.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE legacy_disruption_platforms (
      disruption_id bigint NOT NULL REFERENCES disruptions(id) ON DELETE CASCADE,
      wl_platform_id integer NOT NULL,
      PRIMARY KEY (disruption_id, wl_platform_id)
    )
  `.execute(db)
  await sql`CREATE INDEX legacy_disruption_platforms_platform_idx ON legacy_disruption_platforms (wl_platform_id)`.execute(
    db,
  )
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS legacy_disruption_platforms`.execute(db)
}

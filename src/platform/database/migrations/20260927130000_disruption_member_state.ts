import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * ADR-0035: per-member lifecycle state of a grouped disruption. One grouped
 * Disruption aggregates several raw feed entries (external_references rows);
 * aggregateGroupTimes() folds their times into the public row, which loses
 * exactly the information the lifecycle needs ("23:00 + unknown" becomes
 * "23:00"). This 1:1 extension of external_references keeps each member's own,
 * unaggregated times plus whether it still belongs to the current event.
 *
 * Deliberately a separate table instead of disruption-specific columns on the
 * generic external_references table. Hangs off the reference by FK, so merge,
 * split and ADR-0024 retirement (which all move or retire the reference row)
 * carry the state along without any extra code.
 *
 * No backfill: a missing row means "unknown", which the lifecycle treats
 * conservatively (never expected-expired, no effective end). Every entry still
 * in the feed gets its real times on the next import tick.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE disruption_member_state (
      external_reference_id bigint PRIMARY KEY REFERENCES external_references(id) ON DELETE CASCADE,
      start_time timestamptz NULL,
      end_time timestamptz NULL,
      resume_time timestamptz NULL,
      is_present boolean NOT NULL DEFAULT true,
      missing_since_at timestamptz NULL,
      last_seen_import_run_id bigint NULL REFERENCES import_runs(id) ON DELETE SET NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db)
}

/** Purely additive table — dropping it loses only derived lifecycle state, which the next imports rebuild. */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS disruption_member_state`.execute(db)
}

import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * ADR-0037: each member's own last content (title, description, line names).
 *
 * Wiener Linien's `R<rbl>-<LineID>` names are slots, reused by every new
 * event at that stop. The continuity check (domain/external-id-continuity.ts)
 * must compare a reused slot's new text against *its own* previous text —
 * the Disruption's title/description is "last writer wins" across all
 * members and says nothing about one particular slot.
 *
 * Nullable, no backfill: a missing value means "unknown", and the check then
 * has no event-identity evidence (see disruptions-repository.ts for the one
 * narrow legacy fallback). Every member still in the feed gets its content on
 * the next import tick.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE disruption_member_state
      ADD COLUMN title text NULL,
      ADD COLUMN description text NULL,
      ADD COLUMN line_names text[] NULL
  `.execute(db)
}

/** Purely additive columns — dropping them loses only content the next imports rewrite. */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE disruption_member_state
      DROP COLUMN IF EXISTS line_names,
      DROP COLUMN IF EXISTS description,
      DROP COLUMN IF EXISTS title
  `.execute(db)
}

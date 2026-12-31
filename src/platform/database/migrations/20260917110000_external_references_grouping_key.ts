import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * Enables the "kill group" step (domain/group-split.ts, ADR-0028): each
 * ExternalReference now remembers its own member's last-seen
 * `computeGroupingKey` result, not just the shared Disruption row's single
 * `grouping_key` column (which importDisruptionsBatch overwrites on every
 * content-changing update — whichever member wrote last, not a consensus).
 * Comparing a fresh incoming entry's grouping key against its own sibling
 * members' *persisted* keys (rather than the row's currently-stored value)
 * is what makes divergence detection robust even when not every member of
 * a group appears in the same import tick.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE external_references ADD COLUMN grouping_key text`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE external_references DROP COLUMN IF EXISTS grouping_key`.execute(db)
}

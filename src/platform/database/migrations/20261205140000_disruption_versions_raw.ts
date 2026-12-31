import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * ADR-0052: every new version keeps the unchanged feed object it was built
 * from (diagnosis, later rules). Nullable: older versions, repairs and rows
 * past the retention period (prune-raw-versions) have none. Additive; no
 * existing row changes, so the column is added without a table rewrite.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE disruption_versions ADD COLUMN raw jsonb`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE disruption_versions DROP COLUMN IF EXISTS raw`.execute(db)
}

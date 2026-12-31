import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * Related disruptions (ADR-0040, disruptions-read-repository.ts#loadRelated)
 * look, per listed disruption, for disruptions of the same kind that were
 * still open at its begin: active, or deleted no earlier than that. Without
 * an index on `deleted_at` that meant reading every disruption of the kind
 * for every item of a page (~450k rows of history; ~2.5 s per page of
 * GET /v1/disruptions). With (kind, deleted_at) it is a short
 * range scan per item.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE INDEX disruptions_kind_deleted_at_idx
    ON disruptions (kind, deleted_at)
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX IF EXISTS disruptions_kind_deleted_at_idx`.execute(db)
}

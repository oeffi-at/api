import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * GET /v1/disruptions/stats (ADR-0043) counts every disruption by its begin,
 * `coalesce(start_time, first_seen_at)`, inside a time window over the whole
 * history (~450k rows). No time column of `disruptions` was indexed so far;
 * this expression index lets that window be a range scan instead of a full
 * table scan.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE INDEX disruptions_begin_idx
    ON disruptions ((coalesce(start_time, first_seen_at)))
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX IF EXISTS disruptions_begin_idx`.execute(db)
}

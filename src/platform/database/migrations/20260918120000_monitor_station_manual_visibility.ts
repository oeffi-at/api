import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * A source-independent visibility override for stations that Wiener Linien
 * continues to publish after they have been permanently closed. Unlike
 * `deleted`, the static import must never reset this operator decision.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE monitor_stations
    ADD COLUMN manually_hidden boolean NOT NULL DEFAULT false
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE monitor_stations DROP COLUMN manually_hidden`.execute(db)
}

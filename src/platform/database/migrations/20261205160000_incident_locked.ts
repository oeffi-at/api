import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * Column `disruptions.incident_locked`. Unused, always false: it belonged to
 * an application that never went live. The migration stays because it is
 * already applied. Additive with a constant default, so Postgres adds it
 * without a table rewrite.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE disruptions ADD COLUMN incident_locked boolean NOT NULL DEFAULT false`.execute(
    db,
  )
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE disruptions DROP COLUMN IF EXISTS incident_locked`.execute(db)
}

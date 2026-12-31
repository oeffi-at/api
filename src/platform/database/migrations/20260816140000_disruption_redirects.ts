import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * Phase 3 (Historie und selektive Datenmigration): the redirect mechanism
 * for ADR-0007 ("Slug mit numerischem Fallback/Redirect") — a legacy
 * numeric `traffic_info.id` that gets migrated maps here to the
 * disruption it now belongs to, so `GET /v1/disruptions/{id}` can resolve
 * an old numeric URL to the current slug (see
 * src/modules/disruptions/redirects-repository.ts and
 * src/api/v1/disruptions.route.ts).
 *
 * This table is intentionally created empty by this migration: populating
 * it requires the actual Phase 3 migration script, which is blocked on
 * the unverified `traffic_info_group`/`traffic_info_group_line` legacy
 * schema and real production data analysis — neither available in this
 * task. The mechanism itself does not depend on that data, so it is not
 * blocked.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE disruption_redirects (
      id bigserial PRIMARY KEY,
      legacy_id text NOT NULL UNIQUE,
      disruption_id bigint NOT NULL REFERENCES disruptions(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db)
  await sql`CREATE INDEX disruption_redirects_disruption_id_idx ON disruption_redirects (disruption_id)`.execute(
    db,
  )
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS disruption_redirects`.execute(db)
}

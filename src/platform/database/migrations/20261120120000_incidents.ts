import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * ADR-0047: Vorfälle. Several Wiener Linien messages of one event (phases,
 * a joint message and its per-line follow-ups) stay separate disruptions
 * but share an incident, so the public page, the list and the statistics
 * can show one event once. Only incidents of two or more disruptions exist;
 * `incident_id` stays null for every other disruption.
 *
 * `public_id` is the slug of the member seen first — still reachable as a
 * disruption page (or a redirect to one), so it never 404s.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE incidents (
      id BIGSERIAL PRIMARY KEY,
      public_id TEXT NOT NULL UNIQUE,
      provider_id TEXT NOT NULL REFERENCES providers(id),
      title TEXT NOT NULL,
      start_time TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `.execute(db)
  await sql`
    ALTER TABLE disruptions
    ADD COLUMN incident_id BIGINT REFERENCES incidents(id) ON DELETE SET NULL
  `.execute(db)
  await sql`
    CREATE INDEX disruptions_incident_id_idx
    ON disruptions (incident_id)
    WHERE incident_id IS NOT NULL
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX IF EXISTS disruptions_incident_id_idx`.execute(db)
  await sql`ALTER TABLE disruptions DROP COLUMN IF EXISTS incident_id`.execute(db)
  await sql`DROP TABLE IF EXISTS incidents`.execute(db)
}

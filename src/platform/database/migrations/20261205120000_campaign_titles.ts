import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * ADR-0050: Aktionen. Texts marked by hand as an operator campaign
 * („Kein Platz für Gewalt“, „Frohe Weihnachten“) instead of a disruption.
 * Keyed by provider and normalized title (domain/campaign.ts), so a later
 * repetition of the same text is a campaign too. Additive; no existing row
 * changes.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE campaign_titles (
      provider_id TEXT NOT NULL REFERENCES providers(id),
      title_key TEXT NOT NULL,
      title TEXT NOT NULL,
      marked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (provider_id, title_key)
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS campaign_titles`.execute(db)
}

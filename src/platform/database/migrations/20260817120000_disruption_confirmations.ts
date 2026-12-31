import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * Phase 5, module 4 (Störungsbestätigungen — original rebuild plan,
 * Phase 5). No legacy equivalent exists — this is a new, öffi.at-own, purely informational
 * "N people confirmed this" counter, additive to (not replacing) the
 * existing external Wiener-Linien confirmation link in the frontend. See
 * docs/adr/0012-disruption-confirmations-policy.md for the four
 * policy decisions this schema encodes (abuse
 * protection, privacy, retention, significance).
 *
 * `confirmation_count` on `disruptions`: a plain running total, never
 * decremented — mirrors `weather_cache`'s "single row, overwritten, never a
 * growing history" philosophy for the read side, while the write side
 * (`disruption_confirmations`) stays a short-lived dedup table, not a
 * permanent per-user audit log (privacy decision: no raw IP is ever
 * persisted, only a hash — see confirmations-repository.ts).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE disruptions
      ADD COLUMN confirmation_count integer NOT NULL DEFAULT 0
  `.execute(db)

  await sql`
    CREATE TABLE disruption_confirmations (
      disruption_id bigint NOT NULL REFERENCES disruptions(id) ON DELETE CASCADE,
      client_hash text NOT NULL,
      confirmed_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (disruption_id, client_hash)
    )
  `.execute(db)

  // Supports the periodic "delete rows older than the dedup window" sweep
  // in confirmations-repository.ts (no separate cron job — pruned inline on
  // each write, same "no forgotten housekeeping job" reasoning as
  // pruneOldImportRuns in modules/source-health/).
  await sql`
    CREATE INDEX disruption_confirmations_confirmed_at_idx
      ON disruption_confirmations (confirmed_at)
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS disruption_confirmations`.execute(db)
  await sql`ALTER TABLE disruptions DROP COLUMN IF EXISTS confirmation_count`.execute(db)
}

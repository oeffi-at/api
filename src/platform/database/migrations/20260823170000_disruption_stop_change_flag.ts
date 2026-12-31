import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * Adds `is_stop_change` to `disruptions` — a boolean flag, computed once at
 * import time by stop-change-classifier.ts (same "classify once, store the
 * result" philosophy as `kind`/`is_news`, see ADR-0003), marking a
 * disruption as a permanent stop relocation/closure notice ("Haltestelle
 * verlegt"/"Haltestelle ... aufgelassen") rather than a routine service
 * disruption. No legacy equivalent — genuinely new classification, see
 * docs/adr/0014-stop-change-classification.md for why this is an
 * orthogonal boolean rather than a 4th `kind` value (a stop relocation is
 * often *also* a construction disruption, not mutually exclusive with
 * `kind='construction'`), and why the title-pattern is deliberately narrow.
 *
 * Shares `classifier_version` with `kind` (bumped to 2 alongside this
 * migration) rather than getting its own version column — both are outputs
 * of the same import-time classification step (ADR-0014).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE disruptions
      ADD COLUMN is_stop_change boolean NOT NULL DEFAULT false
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE disruptions DROP COLUMN IF EXISTS is_stop_change`.execute(db)
}

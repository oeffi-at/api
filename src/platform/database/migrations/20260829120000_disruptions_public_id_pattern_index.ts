import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * `disruptions.public_id` already has a plain UNIQUE btree
 * (20260816130000_wiener_linien_core_schema.ts), which is enough for exact
 * lookups (`WHERE public_id = ...`) but NOT for the prefix search both the
 * slug-collision check in the live import path
 * (modules/disruptions/disruptions-repository.ts's generateUniqueSlug) and
 * the legacy migration's equivalent
 * (modules/disruptions/legacy-migration/legacy-migration-repository.ts)
 * run: `WHERE public_id LIKE '<base>%'`. Under any non-`C` collation (which
 * is what a normal `text` column uses), Postgres cannot use a plain btree
 * for a `LIKE 'prefix%'` range scan — it falls back to a Seq Scan. That
 * scan grows with the table, so every disruption insert got linearly
 * slower; on the ~450k-row historical migration this compounds into an
 * O(n²) wall — the dominant cause of the "2-3 disruptions per 5 hours"
 * observed during the first run.
 *
 * `text_pattern_ops` is a special operator class that indexes `text` by
 * raw byte order instead of collation order, which *is* usable for
 * `LIKE 'prefix%'`/`~` prefix scans regardless of the column's collation.
 * A second, additional index — the existing UNIQUE btree still does its
 * job for `=` lookups and the uniqueness constraint itself; this one only
 * serves the prefix-search access pattern.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE INDEX disruptions_public_id_pattern_idx
      ON disruptions (public_id text_pattern_ops)
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX IF EXISTS disruptions_public_id_pattern_idx`.execute(db)
}

import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * ADR-0051: Slug v3 `<linie>-<YYYY-MM-DD>-<code>`. The 5-character code alone
 * identifies a disruption, so it is unique across all v3 slugs. Partial
 * index: only public_ids in v3 form count; legacy, v1 and v2 ids are not
 * touched (none of them ends in date plus 5 code characters).
 *
 * The predicate must stay identical to SLUG_V3_PATTERN in
 * modules/disruptions/domain/slug.ts (checked by slug.test.ts), otherwise
 * Postgres cannot use the index for the collision lookup. Additive.
 */
export const SLUG_V3_INDEX_PATTERN =
  '^[a-z0-9]+-[0-9]{4}-[0-9]{2}-[0-9]{2}-[23456789bcdfghjkmnpqrstvwxz]{5}$'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE UNIQUE INDEX disruptions_slug_v3_code_idx
      ON disruptions (right(public_id, 5))
      WHERE public_id ~ ${sql.lit(SLUG_V3_INDEX_PATTERN)}
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX IF EXISTS disruptions_slug_v3_code_idx`.execute(db)
}

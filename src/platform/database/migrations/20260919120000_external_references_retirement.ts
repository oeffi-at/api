import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * ADR-0024: Wiener Linien reuses a `trafficInfo.name`/`poi.name` value (our
 * `external_id`) across unrelated real-world events over time — a
 * continuity check (domain/external-id-continuity.ts) now decides, on each
 * import tick, whether a "known" external_id still describes the same
 * event or has to start a fresh Disruption instead. This migration adds the
 * storage that decision needs: a way to mark an ExternalReference as
 * historical without losing it (invariant: the old
 * Disruption's own record must stay exactly as it was), while still
 * enforcing that at most one *live* mapping exists per
 * (entity_type, provider_id, external_id) at any time.
 *
 * The original table-wide UNIQUE constraint is replaced by a partial unique
 * index scoped to `retired_at IS NULL` — a retired row and its live
 * successor now legitimately share the same triple.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE external_references ADD COLUMN retired_at timestamptz NULL`.execute(db)

  await sql`ALTER TABLE external_references DROP CONSTRAINT external_references_entity_type_provider_id_external_id_key`.execute(
    db,
  )

  await sql`
    CREATE UNIQUE INDEX external_references_active_unique
      ON external_references (entity_type, provider_id, external_id)
      WHERE retired_at IS NULL
  `.execute(db)

  await sql`
    CREATE INDEX external_references_retired_lookup_idx
      ON external_references (entity_type, provider_id, external_id)
      WHERE retired_at IS NOT NULL
  `.execute(db)
}

/**
 * Explicitly irreversible once this feature has actually retired an
 * external_id: at that point multiple rows legitimately share the same
 * (entity_type, provider_id, external_id) triple (one retired, one live),
 * which the old table-wide UNIQUE constraint this restores cannot hold —
 * `ADD CONSTRAINT` would simply fail. Reconciling those rows automatically
 * (deleting/merging retired history) would violate the same invariant this
 * migration exists to serve, so this refuses up front with a clear reason
 * instead of failing deep inside a bare constraint-violation error.
 */
export async function down(db: Kysely<unknown>): Promise<void> {
  const duplicates = await sql<{ count: string }>`
    SELECT count(*) AS count FROM (
      SELECT entity_type, provider_id, external_id
      FROM external_references
      GROUP BY entity_type, provider_id, external_id
      HAVING count(*) > 1
    ) dup
  `.execute(db)
  const duplicateCount = Number(duplicates.rows[0]?.count ?? 0)
  if (duplicateCount > 0) {
    throw new Error(
      `Cannot roll back migration 20260919120000: ${duplicateCount} (entity_type, provider_id, external_id) ` +
        'combination(s) have more than one row (a retired mapping plus its live successor) — ' +
        'restoring the old table-wide UNIQUE constraint would fail. This migration is irreversible ' +
        "once ADR-0024's retirement mechanism has actually retired an external_id; reconciling those " +
        'rows automatically would discard the history it exists to preserve.',
    )
  }

  await sql`DROP INDEX IF EXISTS external_references_retired_lookup_idx`.execute(db)
  await sql`DROP INDEX IF EXISTS external_references_active_unique`.execute(db)
  await sql`
    ALTER TABLE external_references
      ADD CONSTRAINT external_references_entity_type_provider_id_external_id_key
      UNIQUE (entity_type, provider_id, external_id)
  `.execute(db)
  await sql`ALTER TABLE external_references DROP COLUMN retired_at`.execute(db)
}

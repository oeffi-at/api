import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * Pure infrastructure, not domain logic: enables the PostGIS extension
 * required by the fixed tech stack (docs/PROJECT_GUIDE.md §3). Proves the
 * migration mechanism end-to-end in Phase 1 without introducing any
 * disruption/operator/line/stop tables (keine Provider-Fachlogik in Phase 1).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`CREATE EXTENSION IF NOT EXISTS postgis`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP EXTENSION IF EXISTS postgis`.execute(db)
}

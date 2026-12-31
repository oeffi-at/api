// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'

import { loadConfig } from '../../config/env.js'
import { createLogger } from '../../logging/logger.js'
import { closeDb, createDb } from '../db.js'

/**
 * `pnpm db:reset-disruptions` — clears only the disruption-related tables so
 * `pnpm job:migrate:legacy-history` can be re-run from a clean slate (needs only `pg`,
 * no pg_dump/pg_restore).
 *
 * `TRUNCATE disruptions ... CASCADE` takes every FK-linked child table with
 * it (disruption_versions, disruption_impacts, disruption_redirects,
 * disruption_confirmations, legacy_disruption_platforms, disruption_media —
 * whatever currently has `REFERENCES disruptions(id)`, without this script
 * needing to enumerate them and rot as the schema evolves).
 *
 * `external_references` is NOT touched by that cascade — `entity_id` there
 * is a bare bigint, not a real FK (it's a generic entity_type/entity_id
 * pair), so it needs a scoped DELETE instead of a blind TRUNCATE. Every
 * external_references row is currently entity_type='disruption' in
 * practice, but scoping this explicitly costs nothing and stays correct if
 * that ever changes.
 *
 * Deliberately NOT touched: operators/providers (required seed data —
 * findOperatorBySlug() throws if missing), lines/categories/category_groups
 * (idempotently re-upserted by every import anyway, no need to wipe), and
 * everything from Phase 5 (stops, stop_lines, monitor_stations,
 * monitor_platforms, weather_cache, map_state) — unrelated to disruption
 * history, left alone on purpose.
 */
async function main(): Promise<void> {
  if (!process.argv.includes('--force')) {
    console.error('Refusing to run without --force (this deletes disruption data).')
    process.exitCode = 1
    return
  }

  const config = loadConfig()
  const logger = createLogger(config)
  logger.warn(
    { host: config.DB_HOST, database: config.DB_NAME },
    'reset-disruptions: about to clear all disruption data from this database',
  )

  const db = createDb(config, { max: 2 })
  try {
    await sql`TRUNCATE TABLE disruptions RESTART IDENTITY CASCADE`.execute(db)
    await sql`TRUNCATE TABLE import_runs RESTART IDENTITY CASCADE`.execute(db)
    await sql`TRUNCATE TABLE source_status`.execute(db)
    const deleted = await db
      .deleteFrom('external_references')
      .where('entity_type', '=', 'disruption')
      .executeTakeFirst()

    logger.info(
      { externalReferencesDeleted: Number(deleted.numDeletedRows) },
      'reset-disruptions: done',
    )
  } finally {
    await closeDb(db)
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

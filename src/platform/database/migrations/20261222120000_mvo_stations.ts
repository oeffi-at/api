// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * ADR-0057, Task 4c: the MVO station register.
 *
 * - Provider `mvo` (Mobilitätsverbünde Österreich OG) for import runs and the
 *   source status `stations_mvo`.
 * - `mvo_data_set_versions`: the imported version of each MVO data set. The
 *   platform sends neither ETag nor Last-Modified, so a new version is told
 *   by `dataSetVersion.id`; `version_created` dates the data for the licence
 *   rule L1 (data older than MVO_MAX_VERSION_AGE_DAYS is switched off);
 *   `station_count` is the deletion guard's baseline, also once L1 has
 *   hidden every station.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    INSERT INTO providers (id, display_name, kind, capabilities, active)
    VALUES ('mvo', 'Mobilitätsverbünde Österreich', 'transit_provider', ARRAY['StationDirectory'], true)
    ON CONFLICT (id) DO NOTHING
  `.execute(db)

  await sql`
    CREATE TABLE mvo_data_set_versions (
      data_set_id text PRIMARY KEY,
      year text NOT NULL,
      version_id text NOT NULL,
      version_created timestamptz NOT NULL,
      station_count integer NOT NULL DEFAULT 0,
      imported_at timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const rows = await sql<{ count: string }>`
    SELECT count(*) AS count FROM monitor_stations WHERE source = 'mvo'
  `.execute(db)
  if (Number(rows.rows[0]?.count ?? 0) > 0) {
    throw new Error('monitor_stations holds MVO stations; remove them before rolling back')
  }
  await sql`DROP TABLE mvo_data_set_versions`.execute(db)
  await sql`DELETE FROM import_runs WHERE provider_id = 'mvo'`.execute(db)
  await sql`DELETE FROM source_status WHERE provider_id = 'mvo'`.execute(db)
  await sql`DELETE FROM providers WHERE id = 'mvo'`.execute(db)
}

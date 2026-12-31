import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * Adds `wl_line_id` to `monitor_platforms` — Wiener Linien's own
 * `FK_LINIEN_ID` from `steige.csv`, already parsed by
 * monitor-static-mapping.ts (`RawMonitorPlatform.linienId`) but until now
 * discarded after resolving it to the denormalized `line_name` display
 * string (see 20260817140000_monitor_stops.ts's doc comment).
 *
 * Needed for GET /v1/monitor/lines/{line}/route (docs/adr/0025-monitor-line-route.md):
 * a live-data audit found 5 line names (41A, 86A, 89A, N24, N35) that each
 * cover two distinct `FK_LINIEN_ID` route variants (a regular bus plus a
 * Rufbus/on-demand variant), each with its own independent `REIHENFOLGE`
 * numbering — grouping by `(line_name, direction)` alone produces genuine
 * duplicate `sort_order` values for those lines. `wl_line_id` is the real,
 * source-provided key that tells the two apart, so the route endpoint can
 * build correct variants instead of guessing.
 *
 * Nullable: existing rows only get this value on the next scheduled
 * `job:import:wiener-linien-monitor-static` run (a full upsert of every
 * active platform, see run-monitor-static-import.ts), not via a manual
 * backfill here.
 *
 * `bigint`, not `integer`: `FK_LINIEN_ID` is an opaque
 * WL-assigned identifier, not a value this project controls the range of.
 * All real values seen so far fit comfortably in `integer`, but the
 * project's own fixture data (`wl_monitor_platforms_sample.csv`) already
 * contains an out-of-int32-range id (`9999999999`, used to exercise the
 * "line not found in linien.csv" placeholder-name path) — `integer` would
 * make that one row's insert fail and roll back the entire static-directory
 * import batch. `bigint` values in this range are read back as plain JS
 * numbers, not strings, via the global `pg` type-parser override in
 * platform/database/db.ts (safe here: real ids are far below
 * Number.MAX_SAFE_INTEGER).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE monitor_platforms
      ADD COLUMN wl_line_id bigint
  `.execute(db)
  await sql`CREATE INDEX monitor_platforms_wl_line_id_idx ON monitor_platforms (wl_line_id)`.execute(
    db,
  )
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX IF EXISTS monitor_platforms_wl_line_id_idx`.execute(db)
  await sql`ALTER TABLE monitor_platforms DROP COLUMN IF EXISTS wl_line_id`.execute(db)
}

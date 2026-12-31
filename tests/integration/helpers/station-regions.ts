// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely } from 'kysely'

import type { DB } from '../../../src/platform/database/types.js'

/**
 * Tests that write `monitor_stations` directly bypass the Wiener Linien
 * import, which puts every station into the region `wien` (ADR-0057). Public
 * reads only see stations of that region, so such tests call this afterwards.
 */
export async function assignStationsToWien(db: Kysely<DB>): Promise<void> {
  await sql`
    INSERT INTO station_regions (station_id, region)
    SELECT id, 'wien' FROM monitor_stations
    ON CONFLICT DO NOTHING
  `.execute(db)
}

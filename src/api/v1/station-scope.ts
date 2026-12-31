// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'

import { listLines } from '../../modules/lines/lines-repository.js'
import { findMonitorStationWithPlatforms } from '../../modules/monitor/monitor-repository.js'
import type { DB } from '../../platform/database/types.js'

export interface StationScope {
  /** Line ids of this station's own platforms (may be empty, see below). */
  lineIds: number[]
  /** RBLs of this station's own platforms. */
  rbls: number[]
}

/**
 * Resolves an Abfahrtsmonitor station into what `stationScopePredicate`
 * (modules/disruptions/disruptions-read-repository.ts) filters on. Shared by
 * GET /v1/monitor/stations/{id}/disruptions and the `station_id` filter of
 * GET /v1/disruptions/stats (ADR-0043). `null` = no such (visible) station.
 *
 * The platforms' line names resolve to line ids — the same pre-filter
 * GET /v1/disruptions?line_ids=... uses, just resolved server-side instead
 * of by the caller. lineIds may end up empty (e.g. a platform's line name
 * doesn't resolve to any static line row yet) — that must NOT short-circuit
 * to an empty result, since an exact RBL match is still relevant regardless
 * of whether this station's own lines resolved at all.
 */
export async function resolveStationScope(
  db: Kysely<DB>,
  stationId: number,
): Promise<StationScope | null> {
  const station = await findMonitorStationWithPlatforms(db, stationId)
  if (!station) {
    return null
  }
  const lineNames = [...new Set(station.platforms.map((p) => p.lineName))]
  const rbls = station.platforms.map((p) => p.rbl)
  const lines = await listLines(db, { operatorSlug: 'wiener-linien', nameIn: lineNames })
  return { lineIds: lines.map((l) => l.id), rbls }
}

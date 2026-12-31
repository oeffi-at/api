// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Row shapes read from the legacy MySQL/MariaDB database (read-only — see
 * legacy-source.ts), verified against real legacy data. Field names are already camelCased; mapping
 * from the legacy snake_case/backtick-quoted columns happens in
 * legacy-mysql-source.ts, not here.
 */

export interface LegacyCategoryGroup {
  id: number
  name: string
}

export interface LegacyCategory {
  id: number
  groupId: number | null
  name: string
  title: string
}

/**
 * A `traffic_info_group` row — the deduped "real disruption" identity for
 * grouped (non-news/elevator) disruptions. Only the fields the migration
 * actually needs: `deleted`/`timestampDeleted` are the authoritative
 * deletion rollup; title/description/times are
 * deliberately NOT read here — the disruption's content comes from the
 * reconstructed version timeline (version-timeline.ts) over its members, not
 * this denormalized rollup row (see the Phase 3 migration plan's mapping
 * decisions).
 */
export interface LegacyGroup {
  id: number
  category: number
  deleted: boolean
  timestampDeleted: Date | null
}

/**
 * A `traffic_info` row — the raw, per-import-cycle entry. `group` is the
 * FK-less pointer to a `LegacyGroup.id` (or null/orphaned, ~9.5% of the rows).
 */
export interface LegacyTrafficInfo {
  id: number
  wlId: string
  timestampCreated: Date
  timestampDeleted: Date | null
  deleted: boolean
  category: number
  priority: number | null
  owner: string | null
  title: string
  /** Raw HTML, frozen at first-seen (legacy never updates this column again). */
  description: string
  startTime: Date | null
  endTime: Date | null
  resumeTime: Date | null
  group: number | null
}

export interface LegacyUpdate {
  id: number
  trafficInfoId: number
  timestamp: Date
  /** Raw HTML — the new text at detection time. */
  description: string
}

/** `traffic_info_elevator` — strictly 1:1 with a `traffic_info.id`. */
export interface LegacyElevator {
  trafficInfoId: number
  reason: string | null
  location: string | null
  station: string | null
  status: string | null
  towards: string | null
}

export interface LegacyPlatformRow {
  trafficInfoId: number
  wlPlatformId: number
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type {
  LegacyCategory,
  LegacyCategoryGroup,
  LegacyElevator,
  LegacyGroup,
  LegacyPlatformRow,
  LegacyTrafficInfo,
  LegacyUpdate,
} from './legacy-types.js'

/**
 * Read-only access to the legacy MySQL/MariaDB database, kept behind an
 * interface so run-legacy-migration.ts is testable against an in-memory fake
 * (see tests/integration/legacy-migration.integration.test.ts) without a
 * real MySQL instance, and so the real implementation
 * (legacy-mysql-source.ts) can be swapped without touching orchestration
 * logic. The legacy backend stays strictly read-only (CLAUDE.md) — no method
 * here ever writes.
 *
 * `stream*` methods are async iterables of keyset-paginated pages, not
 * arrays — `traffic_info_platform` alone has ~6.8M rows and must never be materialized in full.
 */
export interface LegacySource {
  /** legacy `line.id -> line.name`, small (a few hundred rows) — loaded once. */
  loadLineNames(): Promise<Map<number, string>>

  /** `traffic_info_category_group`/`traffic_info_category`, small (~25 rows) — loaded once. */
  loadCategories(): Promise<{ groups: LegacyCategoryGroup[]; categories: LegacyCategory[] }>

  /**
   * `traffic_info_group` rows that have at least one real (non-news/
   * elevator) member — i.e. genuinely clustered disruptions. Keyset-paginated by ascending id.
   */
  streamGroups(batchSize: number): AsyncIterable<LegacyGroup[]>

  /** Members of a group (`traffic_info WHERE group = groupId AND category NOT IN (-1, 13296)`). */
  fetchGroupMembers(groupId: number): Promise<LegacyTrafficInfo[]>

  /** The group's line union (`traffic_info_group_line.traffic_info = groupId`, despite the column name). */
  fetchGroupLineIds(groupId: number): Promise<number[]>

  /**
   * `traffic_info` rows that are their own disruption: self-grouping
   * category (-1/13296), `group IS NULL`, or an orphaned `group` pointer
   * (~9.5% of the rows). Mutually
   * exclusive with, and jointly exhaustive alongside, streamGroups()'s
   * members. Keyset-paginated by ascending id.
   */
  streamStandaloneRawRows(batchSize: number): AsyncIterable<LegacyTrafficInfo[]>

  /** Per-raw-entry line associations (`traffic_info_line`), for standalone disruptions. */
  fetchRawLineIds(trafficInfoIds: number[]): Promise<Map<number, number[]>>

  /** `traffic_info_update` rows for the given raw entries, any order. */
  fetchUpdates(trafficInfoIds: number[]): Promise<LegacyUpdate[]>

  /** `traffic_info_elevator` rows (1:1 with a `traffic_info.id`) present among the given ids. */
  fetchElevators(trafficInfoIds: number[]): Promise<Map<number, LegacyElevator>>

  /** The full `traffic_info_platform` fan-out, keyset-paginated by `(traffic_info, platform)`. */
  streamPlatformRows(chunkSize: number): AsyncIterable<LegacyPlatformRow[]>
}

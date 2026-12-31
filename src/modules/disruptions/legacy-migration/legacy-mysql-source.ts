// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import mysql from 'mysql2/promise'
import type { Connection, RowDataPacket } from 'mysql2/promise'

import type { LegacyMysqlConfig } from './legacy-mysql-config.js'
import type { LegacySource } from './legacy-source.js'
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
 * Real `LegacySource` implementation against a MySQL/MariaDB connection —
 * read-only, never writes (CLAUDE.md: the legacy backend stays read-only).
 * Column names/types match the verified legacy schema. `` `group` `` and `` `timestamp` `` are
 * backtick-quoted throughout — both are legacy column names that collide
 * with MySQL reserved words.
 */
export class LegacyMysqlSource implements LegacySource {
  private constructor(private readonly connection: Connection) {}

  static async connect(config: LegacyMysqlConfig): Promise<LegacyMysqlSource> {
    const connection = await mysql.createConnection({
      host: config.LEGACY_MYSQL_HOST,
      port: config.LEGACY_MYSQL_PORT,
      user: config.LEGACY_MYSQL_USER,
      password: config.LEGACY_MYSQL_PASSWORD,
      database: config.LEGACY_MYSQL_DATABASE,
      // Without this, mysql2 parses DATETIME/TIMESTAMP columns in the
      // *host machine's* local timezone (its documented default is
      // 'local') — harmless as long as the job always ran on the same
      // UTC-configured server, but running it from a different
      // machine (e.g. a Europe/Vienna laptop) would then silently shift
      // every migrated first_seen_at/valid_from/deleted_at/start_time by
      // 1-2h, AND change every content_hash (derived from
      // startTime.toISOString(), see domain/content-hash.ts) with it —
      // undetectable without a spot check against the legacy site. 'Z'
      // pins client-side parsing to UTC, matching the dump's own
      // `SET time_zone = "+00:00"` header.
      timezone: 'Z',
    })
    // The client-side `timezone` option above only affects how mysql2
    // parses values already returned by the server — TIMESTAMP columns are
    // additionally converted server-side using the session's time_zone
    // before that. Setting it explicitly closes that gap too.
    await connection.query("SET SESSION time_zone = '+00:00'")
    return new LegacyMysqlSource(connection)
  }

  async close(): Promise<void> {
    await this.connection.end()
  }

  async loadLineNames(): Promise<Map<number, string>> {
    const [rows] = await this.connection.query<(RowDataPacket & { id: number; name: string })[]>(
      'SELECT id, name FROM line',
    )
    return new Map(rows.map((row) => [row.id, row.name]))
  }

  async loadCategories(): Promise<{ groups: LegacyCategoryGroup[]; categories: LegacyCategory[] }> {
    const [groupRows] = await this.connection.query<
      (RowDataPacket & { id: number; name: string })[]
    >('SELECT id, name FROM traffic_info_category_group')
    const [categoryRows] = await this.connection.query<
      (RowDataPacket & { id: number; group: number | null; name: string; title: string })[]
    >('SELECT id, `group`, name, title FROM traffic_info_category')

    return {
      groups: groupRows.map((row) => ({ id: row.id, name: row.name })),
      categories: categoryRows.map((row) => ({
        id: row.id,
        groupId: row.group,
        name: row.name,
        title: row.title,
      })),
    }
  }

  async *streamGroups(batchSize: number): AsyncIterable<LegacyGroup[]> {
    let lastId = 0
    for (;;) {
      // .query() (text protocol, client-side value interpolation), not
      // .execute() (prepared statement/binary protocol) — mysql2 fails a
      // bound LIMIT parameter under .execute() with "ER_WRONG_ARGUMENTS:
      // Incorrect arguments to mysqld_stmt_execute" on some MySQL/mysql2
      // version combinations. batchSize is an internally-controlled,
      // zod-validated positive integer (never user input), so the client-
      // side escaping .query() does is exactly as safe here.
      const [rows] = await this.connection.query<
        (RowDataPacket & {
          id: number
          category: number
          deleted: number
          timestamp_deleted: Date | null
        })[]
      >(
        `SELECT g.id, g.category, g.deleted, g.timestamp_deleted
         FROM traffic_info_group g
         WHERE g.id > ?
           AND EXISTS (
             SELECT 1 FROM traffic_info ti
             WHERE ti.\`group\` = g.id AND ti.category NOT IN (-1, 13296)
           )
         ORDER BY g.id
         LIMIT ?`,
        [lastId, batchSize],
      )
      if (rows.length === 0) {
        return
      }
      yield rows.map((row) => ({
        id: row.id,
        category: row.category,
        deleted: Boolean(row.deleted),
        timestampDeleted: row.timestamp_deleted,
      }))
      lastId = rows[rows.length - 1]!.id
    }
  }

  async fetchGroupMembers(groupId: number): Promise<LegacyTrafficInfo[]> {
    const [rows] = await this.connection.execute<TrafficInfoRow[]>(
      `SELECT id, wl_id, timestamp_created, timestamp_deleted, deleted, category, priority, owner,
              title, description, start_time, end_time, resume_time, \`group\`
       FROM traffic_info
       WHERE \`group\` = ? AND category NOT IN (-1, 13296)
       ORDER BY id`,
      [groupId],
    )
    return rows.map(toTrafficInfo)
  }

  async fetchGroupLineIds(groupId: number): Promise<number[]> {
    const [rows] = await this.connection.execute<(RowDataPacket & { line: number })[]>(
      'SELECT DISTINCT line FROM traffic_info_group_line WHERE traffic_info = ?',
      [groupId],
    )
    return rows.map((row) => row.line)
  }

  async *streamStandaloneRawRows(batchSize: number): AsyncIterable<LegacyTrafficInfo[]> {
    let lastId = 0
    for (;;) {
      // .query(), not .execute() — see streamGroups()'s comment above.
      const [rows] = await this.connection.query<TrafficInfoRow[]>(
        `SELECT ti.id, ti.wl_id, ti.timestamp_created, ti.timestamp_deleted, ti.deleted, ti.category,
                ti.priority, ti.owner, ti.title, ti.description, ti.start_time, ti.end_time,
                ti.resume_time, ti.\`group\`
         FROM traffic_info ti
         LEFT JOIN traffic_info_group g ON g.id = ti.\`group\`
         WHERE ti.id > ?
           AND (ti.category IN (-1, 13296) OR ti.\`group\` IS NULL OR g.id IS NULL)
         ORDER BY ti.id
         LIMIT ?`,
        [lastId, batchSize],
      )
      if (rows.length === 0) {
        return
      }
      yield rows.map(toTrafficInfo)
      lastId = rows[rows.length - 1]!.id
    }
  }

  async fetchRawLineIds(trafficInfoIds: number[]): Promise<Map<number, number[]>> {
    const result = new Map<number, number[]>()
    if (trafficInfoIds.length === 0) {
      return result
    }
    const [rows] = await this.connection.query<
      (RowDataPacket & { traffic_info: number; line: number })[]
    >('SELECT traffic_info, line FROM traffic_info_line WHERE traffic_info IN (?)', [
      trafficInfoIds,
    ])
    for (const row of rows) {
      const list = result.get(row.traffic_info) ?? []
      list.push(row.line)
      result.set(row.traffic_info, list)
    }
    return result
  }

  async fetchUpdates(trafficInfoIds: number[]): Promise<LegacyUpdate[]> {
    if (trafficInfoIds.length === 0) {
      return []
    }
    const [rows] = await this.connection.query<
      (RowDataPacket & { id: number; traffic_info: number; timestamp: Date; description: string })[]
    >(
      'SELECT id, traffic_info, `timestamp`, description FROM traffic_info_update WHERE traffic_info IN (?)',
      [trafficInfoIds],
    )
    return rows.map((row) => ({
      id: row.id,
      trafficInfoId: row.traffic_info,
      timestamp: row.timestamp,
      description: row.description,
    }))
  }

  async fetchElevators(trafficInfoIds: number[]): Promise<Map<number, LegacyElevator>> {
    const result = new Map<number, LegacyElevator>()
    if (trafficInfoIds.length === 0) {
      return result
    }
    const [rows] = await this.connection.query<
      (RowDataPacket & {
        id: number
        reason: string | null
        location: string | null
        station: string | null
        status: string | null
        towards: string | null
      })[]
    >(
      'SELECT id, reason, location, station, status, towards FROM traffic_info_elevator WHERE id IN (?)',
      [trafficInfoIds],
    )
    for (const row of rows) {
      result.set(row.id, {
        trafficInfoId: row.id,
        reason: row.reason,
        location: row.location,
        station: row.station,
        status: row.status,
        towards: row.towards,
      })
    }
    return result
  }

  async *streamPlatformRows(chunkSize: number): AsyncIterable<LegacyPlatformRow[]> {
    let lastTrafficInfo = 0
    let lastPlatform = 0
    for (;;) {
      // .query(), not .execute() — see streamGroups()'s comment above.
      const [rows] = await this.connection.query<
        (RowDataPacket & { traffic_info: number; platform: number })[]
      >(
        `SELECT traffic_info, platform
         FROM traffic_info_platform
         WHERE (traffic_info > ?) OR (traffic_info = ? AND platform > ?)
         ORDER BY traffic_info, platform
         LIMIT ?`,
        [lastTrafficInfo, lastTrafficInfo, lastPlatform, chunkSize],
      )
      if (rows.length === 0) {
        return
      }
      yield rows.map((row) => ({ trafficInfoId: row.traffic_info, wlPlatformId: row.platform }))
      const lastRow = rows[rows.length - 1]!
      lastTrafficInfo = lastRow.traffic_info
      lastPlatform = lastRow.platform
    }
  }
}

type TrafficInfoRow = RowDataPacket & {
  id: number
  wl_id: string
  timestamp_created: Date
  timestamp_deleted: Date | null
  deleted: number
  category: number
  priority: number | null
  owner: string | null
  title: string
  description: string
  start_time: Date | null
  end_time: Date | null
  resume_time: Date | null
  group: number | null
}

function toTrafficInfo(row: TrafficInfoRow): LegacyTrafficInfo {
  return {
    id: row.id,
    wlId: row.wl_id,
    timestampCreated: row.timestamp_created,
    timestampDeleted: row.timestamp_deleted,
    deleted: Boolean(row.deleted),
    category: row.category,
    priority: row.priority,
    owner: row.owner,
    title: row.title,
    description: row.description,
    startTime: row.start_time,
    endTime: row.end_time,
    resumeTime: row.resume_time,
    group: row.group,
  }
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import mysql from 'mysql2/promise'
import type { Connection, RowDataPacket } from 'mysql2/promise'
import { sql } from 'kysely'
import type { Transaction } from 'kysely'

import { loadLegacyMysqlConfig } from '../../../modules/disruptions/legacy-migration/legacy-mysql-config.js'
import type { LegacyMysqlConfig } from '../../../modules/disruptions/legacy-migration/legacy-mysql-config.js'
import {
  RULE_LEVELS,
  clusterRows,
  removableRowIds,
  summarizeLevel,
  summarizeLifecycle,
  summarizeLifetimes,
  toDupRow,
  topWlIds,
} from '../../../modules/disruptions/legacy-migration/wlid-duplicates.js'
import type {
  LegacyDupRow,
  RuleLevel,
} from '../../../modules/disruptions/legacy-migration/wlid-duplicates.js'
import { loadConfig } from '../../config/env.js'
import { STATS_TIMEZONE } from '../../../modules/disruptions/domain/disruption-stats.js'
import { closeDb, createDb } from '../db.js'
import type { DB } from '../types.js'
import { parseReportLegacyWlIdDuplicatesArgs } from './report-legacy-wlid-duplicates-args.js'

/**
 * `pnpm db:report-legacy-wlid-duplicates` — read-only report on how often the
 * same legacy `wl_id` occurs and how long the rows lived. A `wl_id` is a slot
 * in the Wiener Linien feed; the legacy importer matches an existing row by
 * `wl_id = ? AND deleted = 0`, so a notice that disappeared and reappeared
 * becomes a new row by design. The report therefore does not claim that
 * repeated rows are errors: it shows how identical they are (three rule
 * levels side by side), whether two rows of one `wl_id` ever lived at the
 * same time, and the lifetime (created → deleted) per day or month, e.g. to
 * tell the ~212k rows of June 2024 apart from a normal week.
 *
 * Reads the legacy MySQL (`LEGACY_MYSQL_*`, same variables as the history
 * migration) and maps the rows to our disruptions via
 * `disruption_redirects.legacy_id`. Never writes: MySQL session and
 * PostgreSQL transaction are both READ ONLY, there is no --force. (The name
 * says "duplicates" for historical reasons; the rows are not assumed to be
 * duplicates.)
 */

const BATCH_SIZE = 5_000
const MAP_CHUNK = 5_000

interface TrafficInfoRow extends RowDataPacket {
  id: number
  wl_id: string | null
  timestamp_created: Date | null
  timestamp_deleted: Date | null
  category: number | null
  title: string | null
  description: string | null
  start_time: Date | null
  end_time: Date | null
}

/** Same connection settings as LegacyMysqlSource, plus a READ ONLY session. */
async function connectLegacyReadOnly(config: LegacyMysqlConfig): Promise<Connection> {
  const connection = await mysql.createConnection({
    host: config.LEGACY_MYSQL_HOST,
    port: config.LEGACY_MYSQL_PORT,
    user: config.LEGACY_MYSQL_USER,
    password: config.LEGACY_MYSQL_PASSWORD,
    database: config.LEGACY_MYSQL_DATABASE,
    // Pin client-side parsing to UTC, see LegacyMysqlSource.connect().
    timezone: 'Z',
  })
  await connection.query("SET SESSION time_zone = '+00:00'")
  await connection.query('SET SESSION TRANSACTION READ ONLY')
  return connection
}

async function resolveWindow(
  trx: Transaction<DB>,
  args: ReturnType<typeof parseReportLegacyWlIdDuplicatesArgs>,
): Promise<{ from: Date; to: Date } | null> {
  if (args.all) {
    return null
  }
  if (args.month === undefined) {
    return { from: args.from!, to: args.to! }
  }
  const { year, month } = args.month
  const result = await sql<{ from_ts: string | Date; to_ts: string | Date }>`
    select make_timestamptz(${year}, ${month}, 1, 0, 0, 0, ${STATS_TIMEZONE}) as from_ts,
           make_timestamptz(${year}, ${month}, 1, 0, 0, 0, ${STATS_TIMEZONE}) + interval '1 month' as to_ts`.execute(
    trx,
  )
  const row = result.rows[0]!
  return { from: new Date(row.from_ts), to: new Date(row.to_ts) }
}

async function loadLegacyRows(
  connection: Connection,
  window: { from: Date; to: Date } | null,
): Promise<{ rows: LegacyDupRow[]; scanned: number; skipped: number }> {
  const rows: LegacyDupRow[] = []
  let scanned = 0
  let skipped = 0
  let lastId = 0
  for (;;) {
    // .query(), not .execute() — same as LegacyMysqlSource (LIMIT placeholders).
    const [batch] = await connection.query<TrafficInfoRow[]>(
      `SELECT id, wl_id, timestamp_created, timestamp_deleted, category, title, description,
              start_time, end_time
       FROM traffic_info
       WHERE id > ?
         ${window ? 'AND timestamp_created >= ? AND timestamp_created < ?' : ''}
       ORDER BY id
       LIMIT ?`,
      window ? [lastId, window.from, window.to, BATCH_SIZE] : [lastId, BATCH_SIZE],
    )
    if (batch.length === 0) {
      return { rows, scanned, skipped }
    }
    for (const row of batch) {
      scanned += 1
      const dup = toDupRow({
        id: row.id,
        wlId: row.wl_id,
        createdAt: row.timestamp_created,
        deletedAt: row.timestamp_deleted,
        category: row.category,
        title: row.title,
        description: row.description,
        startTime: row.start_time,
        endTime: row.end_time,
      })
      if (dup === null) skipped += 1
      else rows.push(dup)
    }
    lastId = batch[batch.length - 1]!.id
  }
}

interface MappingSummary {
  removableLegacyRows: number
  /** Resolved to one of our disruptions via disruption_redirects. */
  mapped: number
  unmapped: number
  distinctDisruptions: number
  /** Every legacy member of the disruption is a removable copy. */
  fullyRemovableDisruptions: number
  /** The disruption also holds legacy rows that would stay (grouped disruptions). */
  partiallyRemovableDisruptions: number
}

async function mapToDisruptions(
  trx: Transaction<DB>,
  legacyIds: number[],
): Promise<MappingSummary> {
  const removablePerDisruption = new Map<number, number>()
  let mapped = 0
  for (let i = 0; i < legacyIds.length; i += MAP_CHUNK) {
    const chunk = legacyIds.slice(i, i + MAP_CHUNK).map(String)
    const result = await sql<{ disruption_id: number }>`
      select disruption_id from disruption_redirects where legacy_id = any(${chunk}::text[])`.execute(
      trx,
    )
    for (const row of result.rows) {
      mapped += 1
      removablePerDisruption.set(
        row.disruption_id,
        (removablePerDisruption.get(row.disruption_id) ?? 0) + 1,
      )
    }
  }

  const disruptionIds = [...removablePerDisruption.keys()]
  let fully = 0
  let partially = 0
  for (let i = 0; i < disruptionIds.length; i += MAP_CHUNK) {
    const chunk = disruptionIds.slice(i, i + MAP_CHUNK)
    const result = await sql<{ disruption_id: number; members: string }>`
      select disruption_id, count(*) as members from disruption_redirects
      where disruption_id = any(${chunk}::bigint[]) group by disruption_id`.execute(trx)
    for (const row of result.rows) {
      if (Number(row.members) === removablePerDisruption.get(row.disruption_id)) fully += 1
      else partially += 1
    }
  }

  return {
    removableLegacyRows: legacyIds.length,
    mapped,
    unmapped: legacyIds.length - mapped,
    distinctDisruptions: disruptionIds.length,
    fullyRemovableDisruptions: fully,
    partiallyRemovableDisruptions: partially,
  }
}

function seconds(value: number | null): string {
  if (value === null) return '—'
  if (value < 120) return `${Math.round(value)} s`
  if (value < 7200) return `${(value / 60).toFixed(1)} min`
  return `${(value / 3600).toFixed(1)} h`
}

async function main(): Promise<void> {
  const args = parseReportLegacyWlIdDuplicatesArgs(process.argv.slice(2))
  const legacyConfig = loadLegacyMysqlConfig()
  const config = loadConfig()
  const db = createDb(config, { max: 1 })
  const legacy = await connectLegacyReadOnly(legacyConfig)

  try {
    await db.transaction().execute(async (trx) => {
      await sql`SET TRANSACTION READ ONLY`.execute(trx)
      const window = await resolveWindow(trx, args)
      const { rows, scanned, skipped } = await loadLegacyRows(legacy, window)

      const wlIdCounts = new Map<string, number>()
      for (const row of rows) wlIdCounts.set(row.wlId, (wlIdCounts.get(row.wlId) ?? 0) + 1)
      const repeated = [...wlIdCounts.values()].filter((n) => n > 1)

      const levels = {} as Record<
        RuleLevel,
        {
          summary: ReturnType<typeof summarizeLevel>
          lifecycle: ReturnType<typeof summarizeLifecycle>
          mapping: MappingSummary
        }
      >
      for (const level of RULE_LEVELS) {
        const clusters = clusterRows(rows, level)
        levels[level] = {
          summary: summarizeLevel(clusters),
          lifecycle: summarizeLifecycle(clusters),
          mapping: await mapToDisruptions(trx, removableRowIds(clusters)),
        }
      }

      // Per day for windows up to ~2 months, per month otherwise.
      const days = window ? (window.to.getTime() - window.from.getTime()) / 86_400_000 : Infinity
      const lifetimes = summarizeLifetimes(rows, days <= 62 ? 'day' : 'month')

      const report = {
        window: window ? { from: window.from, to: window.to, timezone: STATS_TIMEZONE } : 'all',
        legacyRowsScanned: scanned,
        legacyRowsSkippedWithoutWlIdOrDate: skipped,
        distinctWlIds: wlIdCounts.size,
        wlIdsWithMoreThanOneRow: repeated.length,
        rowsOfRepeatedWlIds: repeated.reduce((sum, n) => sum + n, 0),
        levels,
        lifetimes,
        topWlIds: topWlIds(rows, args.top),
      }

      if (args.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
        return
      }

      const out: string[] = []
      out.push(
        window
          ? `Fenster (timestamp_created): ${window.from.toISOString()} bis ${window.to.toISOString()} (exklusiv)`
          : 'Fenster: gesamte Historie',
      )
      out.push(
        `Altsystem-Zeilen: ${scanned} (ohne nutzbare wl_id/Zeit übersprungen: ${skipped}); verschiedene wl_ids: ${wlIdCounts.size}; wl_ids mit mehr als einer Zeile: ${repeated.length} (zusammen ${report.rowsOfRepeatedWlIds} Zeilen)`,
      )
      const labels: Record<RuleLevel, string> = {
        strict: 'streng (wl_id + Kategorie + Titel + Beschreibung + Start + Ende)',
        content: 'Inhalt (wl_id + Kategorie + Titel + Beschreibung, Zeiten ignoriert)',
        wlid: 'nur wl_id (Inhalt ignoriert)',
      }
      for (const level of RULE_LEVELS) {
        const { summary, lifecycle, mapping } = levels[level]
        out.push(`\nRegel ${level} — ${labels[level]}:`)
        out.push(
          `  Cluster: ${summary.clusters}, Zeilen darin: ${summary.rowsInClusters}, entfernbar (alle außer der ältesten): ${summary.removable}, größter Cluster: ${summary.largestCluster}`,
        )
        out.push(
          `  Abfolge aufeinanderfolgender Kopien: ${lifecycle.pairs}; davon vorher beendet (Löschen → Neuanlegen): ${lifecycle.sequentialPairs}, überlappend (Vorgänger noch aktiv): ${lifecycle.overlappingPairs}`,
        )
        out.push(
          `  Median Abstand der Anlage: ${seconds(lifecycle.medianSecondsBetweenCreations)}; Median beendet → neu angelegt: ${seconds(lifecycle.medianSecondsDeletedToReinserted)}`,
        )
        out.push(
          `  Zuordnung zu unseren Störungen (disruption_redirects): ${mapping.mapped} von ${mapping.removableLegacyRows} zugeordnet (${mapping.unmapped} nicht), ${mapping.distinctDisruptions} Störungen betroffen: ${mapping.fullyRemovableDisruptions} vollständig entfernbar, ${mapping.partiallyRemovableDisruptions} nur teilweise (gruppiert, enthält auch bleibende Zeilen)`,
        )
        const months = Object.entries(summary.removableByMonth).sort(([a], [b]) =>
          a.localeCompare(b),
        )
        if (months.length > 0) {
          out.push(`  Entfernbar je Monat: ${months.map(([m, n]) => `${m}: ${n}`).join(', ')}`)
        }
      }
      out.push(
        `\nLebensdauer (angelegt → beendet), Verteilung: ${Object.entries(lifetimes.histogram)
          .map(([label, n]) => `${label}: ${n}`)
          .join(
            ', ',
          )}; nie beendet: ${lifetimes.neverDeleted}; Ende vor Anlage (ausgeschlossen): ${lifetimes.inconsistent}`,
      )
      out.push(
        `Je ${lifetimes.unit === 'day' ? 'Tag' : 'Monat'} (Wiener Zeit): Zeilen | verschiedene wl_ids | davon unter 15 min beendet | Median Lebensdauer | nie beendet`,
      )
      for (const entry of lifetimes.perBucket) {
        const share = entry.rows > 0 ? Math.round((entry.under15min / entry.rows) * 100) : 0
        out.push(
          `  ${entry.bucket}: ${entry.rows} | ${entry.distinctWlIds} | ${entry.under15min} (${share} %) | ${seconds(entry.medianLifetimeSeconds)} | ${entry.neverDeleted}`,
        )
      }
      out.push(`\nwl_ids mit den meisten Zeilen (Top ${args.top}):`)
      for (const entry of report.topWlIds) {
        out.push(
          `  ${entry.wlId}: ${entry.rows}x, Inhalte: ${entry.distinctContent}, Inhalte+Zeiten: ${entry.distinctStrict}, ${entry.firstCreated} bis ${entry.lastCreated}`,
        )
      }
      process.stdout.write(`${out.join('\n')}\n`)
    })
  } finally {
    await legacy.end()
    await closeDb(db)
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely } from 'kysely'

import type { DB } from '../../platform/database/types.js'
import { LINE_HAS_ROUTE } from '../lines/lines-repository.js'
import type { LineRow } from '../lines/lines-repository.js'
import { campaignDisruptionIds } from './campaign-repository.js'
import { stationScopePredicate } from './disruptions-read-repository.js'
import { noticeTypeExpression } from './notice-type-sql.js'
import { NOTICE_TYPES, STATS_TIMEZONE } from './domain/disruption-stats.js'
import type { NoticeType, StatsInterval } from './domain/disruption-stats.js'

/**
 * Aggregations behind GET /v1/disruptions/stats (ADR-0043). Every metric
 * runs over the same filtered set of disruptions — see `applyFilter`.
 */

export interface DisruptionStatsFilter {
  /** Inclusive lower bound of a disruption's begin (`coalesce(start_time, first_seen_at)`). */
  from: Date
  /** Exclusive upper bound of a disruption's begin. */
  to: Date
  interval: StatsInterval
  topLines: number
  /** OR-combined; `undefined` = every type. */
  types?: readonly NoticeType[]
  provider?: string
  operator?: string
  lineIds?: number[]
  /** Resolved station (ADR-0023/0027), see stationScopePredicate. */
  station?: { rbls: number[]; lineIds: number[] }
  excludedProviders?: string[]
  /** Reference instant for the time-relative `planned` type; defaults to now. */
  now?: Date
}

export interface DisruptionStats {
  total: number
  byType: Array<{ type: NoticeType; count: number }>
  timeline: Array<{ bucketStart: Date; count: number }>
  topLines: Array<{ line: LineRow; count: number }>
}

export { noticeTypeExpression }

/**
 * What is counted (ADR-0047): an incident once, every other disruption on
 * its own. Incident ids are negated so they never meet a disruption id.
 */
const COUNTED = sql<number>`coalesce(-disruptions.incident_id, disruptions.id)`

/** A disruption's begin, the instant it is counted at (indexed, see migration 20261103120000). */
const BEGIN = sql<Date>`coalesce(disruptions.start_time, disruptions.first_seen_at)`

function baseQuery(db: Kysely<DB>, filter: DisruptionStatsFilter, campaignIds: readonly number[]) {
  const now = filter.now ?? new Date()
  let query = db
    .selectFrom('disruptions')
    .innerJoin('operators', 'operators.id', 'disruptions.operator_id')
    // Deleted (ended) disruptions are history and count like active ones.
    .where(sql<boolean>`${BEGIN} >= ${filter.from}`)
    .where(sql<boolean>`${BEGIN} < ${filter.to}`)

  // Campaigns (ADR-0050, Nachtrag 2026-12-05) are no disruptions and do not count.
  if (campaignIds.length > 0) {
    query = query.where('disruptions.id', 'not in', [...campaignIds])
  }
  if (filter.provider) {
    query = query.where('disruptions.provider_id', '=', filter.provider)
  }
  if (filter.operator) {
    query = query.where('operators.slug', '=', filter.operator)
  }
  if (filter.excludedProviders && filter.excludedProviders.length > 0) {
    query = query.where('disruptions.provider_id', 'not in', filter.excludedProviders)
  }
  if (filter.types && filter.types.length > 0) {
    query = query.where(
      sql<boolean>`(${noticeTypeExpression(now)}) = any(${[...filter.types]}::text[])`,
    )
  }
  if (filter.lineIds && filter.lineIds.length > 0) {
    const lineIds = filter.lineIds
    query = query.where('disruptions.id', 'in', (eb) =>
      eb.selectFrom('disruption_impacts').select('disruption_id').where('line_id', 'in', lineIds),
    )
  }
  if (filter.station) {
    query = query.where(stationScopePredicate(filter.station.rbls, filter.station.lineIds))
  }
  return query
}

export async function getDisruptionStats(
  db: Kysely<DB>,
  filter: DisruptionStatsFilter,
): Promise<DisruptionStats> {
  const now = filter.now ?? new Date()
  const noticeType = noticeTypeExpression(now)
  const unit = filter.interval
  const campaignIds = await campaignDisruptionIds(db)

  const byTypeQuery = baseQuery(db, filter, campaignIds)
    .select([noticeType.as('type'), sql<string>`count(distinct ${COUNTED})`.as('count')])
    .groupBy(sql`1`)

  // Local (Vienna) bucket of every counted disruption, then zero-filled
  // against the full series of buckets the window covers.
  const bucketCounts = baseQuery(db, filter, campaignIds)
    .select([
      sql<Date>`date_trunc(${unit}, ${BEGIN} at time zone ${STATS_TIMEZONE})`.as('bucket'),
      sql<string>`count(distinct ${COUNTED})`.as('count'),
    ])
    .groupBy(sql`1`)
  const timelineQuery = sql<{ bucket_start: Date; count: string }>`
    select (series.bucket at time zone ${STATS_TIMEZONE}) as bucket_start,
           coalesce(counts.count, 0) as count
    from generate_series(
      date_trunc(${unit}, ${filter.from}::timestamptz at time zone ${STATS_TIMEZONE}),
      (${filter.to}::timestamptz at time zone ${STATS_TIMEZONE}) - interval '1 microsecond',
      ('1 ' || ${unit})::interval
    ) as series(bucket)
    left join (${bucketCounts}) as counts on counts.bucket = series.bucket
    order by series.bucket
  `

  const counted = baseQuery(db, filter, campaignIds).select('disruptions.id')
  let topLinesQuery = db
    .selectFrom('disruption_impacts')
    .innerJoin('lines', 'lines.id', 'disruption_impacts.line_id')
    .innerJoin('disruptions', 'disruptions.id', 'disruption_impacts.disruption_id')
    .innerJoin('operators', 'operators.id', 'lines.operator_id')
    .leftJoin('modes', 'modes.id', 'lines.mode_id')
    .where('disruption_impacts.disruption_id', 'in', counted)
    .select([
      'lines.id as id',
      'lines.name as name',
      'lines.color as color',
      'lines.deleted as deleted',
      'operators.id as operator_id',
      'operators.slug as operator_slug',
      'operators.name as operator_name',
      'modes.id as mode_id',
      'modes.slug as mode_slug',
      'modes.label_de as mode_label_de',
      'modes.color_default as mode_color_default',
      sql<string>`count(distinct ${COUNTED})`.as('count'),
    ])
    .select(LINE_HAS_ROUTE.as('has_route'))
    .groupBy(['lines.id', 'operators.id', 'modes.id'])
    .orderBy(sql`count(distinct ${COUNTED})`, 'desc')
    .orderBy('lines.name')
    .orderBy('lines.id')
    .limit(filter.topLines)
  // With a line filter, a disruption on 18 and 11A must not push 11A into
  // the ranking of a "line 18" statistic.
  if (filter.lineIds && filter.lineIds.length > 0) {
    topLinesQuery = topLinesQuery.where('disruption_impacts.line_id', 'in', filter.lineIds)
  }

  const [byTypeRows, timelineResult, topLineRows] = await Promise.all([
    byTypeQuery.execute(),
    timelineQuery.execute(db),
    topLinesQuery.execute(),
  ])

  const countsByType = new Map(byTypeRows.map((row) => [row.type, Number(row.count)]))
  const byType = NOTICE_TYPES.map((type) => ({ type, count: countsByType.get(type) ?? 0 }))

  return {
    total: byType.reduce((sum, entry) => sum + entry.count, 0),
    byType,
    timeline: timelineResult.rows.map((row) => ({
      bucketStart: row.bucket_start,
      count: Number(row.count),
    })),
    topLines: topLineRows.map((row) => ({
      line: {
        id: row.id,
        name: row.name,
        color: row.color,
        deleted: row.deleted,
        hasRoute: row.has_route,
        operator: { id: row.operator_id, slug: row.operator_slug, name: row.operator_name },
        mode:
          row.mode_id !== null && row.mode_slug !== null && row.mode_label_de !== null
            ? {
                id: row.mode_id,
                slug: row.mode_slug,
                label: row.mode_label_de,
                colorDefault: row.mode_color_default,
              }
            : null,
      },
      count: Number(row.count),
    })),
  }
}

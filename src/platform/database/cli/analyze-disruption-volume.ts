// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Transaction } from 'kysely'

import { STATS_TIMEZONE } from '../../../modules/disruptions/domain/disruption-stats.js'
import { loadConfig } from '../../config/env.js'
import { closeDb, createDb } from '../db.js'
import type { DB } from '../types.js'
import { parseAnalyzeDisruptionVolumeArgs } from './analyze-disruption-volume-args.js'

/**
 * `pnpm db:analyze-disruption-volume` — read-only analysis of an unusually
 * high disruption count in a window (e.g. the ~212k in June 2024 shown by
 * GET /v1/disruptions/stats). Counts exactly like the statistics do
 * (ADR-0043: a disruption counts at `coalesce(start_time, first_seen_at)`),
 * then breaks the window down to tell real events from artefacts:
 * duplicated titles, grouping-key clones, bulk `first_seen_at` bursts,
 * migrated vs. live rows. Never writes: READ ONLY transaction, no --force.
 */

const BEGIN = sql`coalesce(d.start_time, d.first_seen_at)`

type Row = Record<string, unknown>

async function rows(trx: Transaction<DB>, query: ReturnType<typeof sql>): Promise<Row[]> {
  return (await query.execute(trx)).rows as Row[]
}

function num(value: unknown): number {
  return Number(value)
}

async function resolveWindow(
  trx: Transaction<DB>,
  args: ReturnType<typeof parseAnalyzeDisruptionVolumeArgs>,
): Promise<{ from: Date; to: Date }> {
  if (args.month === undefined) {
    return { from: args.from!, to: args.to! }
  }
  const { year, month } = args.month
  const [row] = await rows(
    trx,
    sql`select make_timestamptz(${year}, ${month}, 1, 0, 0, 0, ${STATS_TIMEZONE}) as from_ts,
               make_timestamptz(${year}, ${month}, 1, 0, 0, 0, ${STATS_TIMEZONE}) + interval '1 month' as to_ts`,
  )
  return {
    from: new Date(row!.from_ts as string | Date),
    to: new Date(row!.to_ts as string | Date),
  }
}

/**
 * `--title`: every copy of one exact title in the window, so one can see what
 * differs between the copies (times, description, hash) — a re-inserted
 * identical notice versus a genuinely recurring one.
 */
async function printCopies(
  trx: Transaction<DB>,
  title: string,
  inWindow: ReturnType<typeof sql>,
  top: number,
  json: boolean,
): Promise<void> {
  const [summary] = await rows(
    trx,
    sql`select count(*) as copies,
               count(distinct d.start_time) as distinct_start_times,
               count(distinct d.end_time) as distinct_end_times,
               count(distinct d.description) as distinct_descriptions,
               count(distinct d.content_hash) as distinct_content_hashes,
               count(distinct d.grouping_key) as distinct_grouping_keys,
               count(distinct date_trunc('second', d.first_seen_at)) as distinct_first_seen_seconds
        from disruptions d where d.title = ${title} and ${inWindow}`,
  )
  const copies = await rows(
    trx,
    sql`select d.public_id,
               to_char(d.start_time at time zone ${STATS_TIMEZONE}, 'YYYY-MM-DD HH24:MI:SS') as start_time,
               to_char(d.end_time at time zone ${STATS_TIMEZONE}, 'YYYY-MM-DD HH24:MI:SS') as end_time,
               to_char(d.first_seen_at at time zone ${STATS_TIMEZONE}, 'YYYY-MM-DD HH24:MI:SS') as first_seen_at,
               to_char(d.deleted_at at time zone ${STATS_TIMEZONE}, 'YYYY-MM-DD HH24:MI:SS') as deleted_at,
               d.content_hash as hash,
               d.grouping_key as grouping_key,
               d.description as description
        from disruptions d where d.title = ${title} and ${inWindow}
        order by d.first_seen_at, d.id limit ${top}`,
  )
  if (json) {
    process.stdout.write(`${JSON.stringify({ title, summary, copies }, null, 2)}\n`)
    return
  }
  const out: string[] = []
  out.push(`Titel: ${JSON.stringify(title)}`)
  out.push(
    `Kopien: ${num(summary!.copies)}; verschieden: start_time ${num(summary!.distinct_start_times)}, end_time ${num(summary!.distinct_end_times)}, Beschreibung ${num(summary!.distinct_descriptions)}, Inhalts-Hash ${num(summary!.distinct_content_hashes)}, Gruppierungsschlüssel ${num(summary!.distinct_grouping_keys)}, first_seen-Sekunden ${num(summary!.distinct_first_seen_seconds)}`,
  )
  out.push(`Die ersten ${copies.length} (nach first_seen_at, Wiener Zeit):`)
  for (const r of copies) {
    out.push(
      `  ${String(r.public_id)} | start ${String(r.start_time ?? '—')} | ende ${String(r.end_time ?? '—')} | gesehen ${String(r.first_seen_at)} | beendet ${String(r.deleted_at ?? '—')} | hash ${String(r.hash).slice(0, 8)} | key ${String(r.grouping_key).slice(0, 12)} | ${JSON.stringify(String(r.description).replace(/\s+/g, ' ').slice(0, 80))}`,
    )
  }
  process.stdout.write(`${out.join('\n')}\n`)
}

async function main(): Promise<void> {
  const args = parseAnalyzeDisruptionVolumeArgs(process.argv.slice(2))
  const config = loadConfig()
  const db = createDb(config, { max: 1 })

  try {
    await db.transaction().execute(async (trx) => {
      await sql`SET TRANSACTION READ ONLY`.execute(trx)
      const { from, to } = await resolveWindow(trx, args)
      const inWindow = sql`${BEGIN} >= ${from} and ${BEGIN} < ${to}`
      const top = args.top

      if (args.title !== undefined) {
        await printCopies(trx, args.title, inWindow, top, args.json)
        return
      }

      const [totals] = await rows(
        trx,
        sql`select count(*) as total,
                   count(*) filter (where d.start_time is null) as without_start_time,
                   count(distinct d.title) as distinct_titles,
                   count(distinct d.grouping_key) as distinct_grouping_keys,
                   count(distinct d.content_hash) as distinct_content_hashes,
                   count(*) filter (where d.deleted_at is not null) as ended
            from disruptions d where ${inWindow}`,
      )

      const byProvider = await rows(
        trx,
        sql`select d.provider_id, d.kind, d.is_news, d.is_stop_change, count(*) as count
            from disruptions d where ${inWindow}
            group by 1, 2, 3, 4 order by count desc`,
      )

      const perDay = await rows(
        trx,
        sql`select to_char(${BEGIN} at time zone ${STATS_TIMEZONE}, 'YYYY-MM-DD') as day, count(*) as count
            from disruptions d where ${inWindow}
            group by 1 order by count desc, day limit ${top}`,
      )

      // Bulk imports/re-inserts show up as bursts of identical first_seen_at.
      const firstSeenBursts = await rows(
        trx,
        sql`select to_char(d.first_seen_at at time zone ${STATS_TIMEZONE}, 'YYYY-MM-DD HH24:00') as hour, count(*) as count
            from disruptions d where ${inWindow}
            group by 1 order by count desc limit ${top}`,
      )

      // Rows created by one import run share their first_seen_at second: the
      // size of those groups shows how many rows a single run produced.
      const [firstSeenGroupStats] = await rows(
        trx,
        sql`with g as (
              select date_trunc('second', d.first_seen_at) as sec, count(*) as n
              from disruptions d where ${inWindow} group by 1)
            select count(*) as seconds,
                   coalesce(max(n), 0) as largest,
                   coalesce(percentile_cont(0.5) within group (order by n), 0) as median,
                   count(*) filter (where n >= 10) as seconds_with_10_or_more,
                   coalesce(sum(n) filter (where n >= 10), 0) as rows_in_those_seconds
            from g`,
      )
      const topFirstSeenSeconds = await rows(
        trx,
        sql`select to_char(date_trunc('second', d.first_seen_at) at time zone ${STATS_TIMEZONE}, 'YYYY-MM-DD HH24:MI:SS') as second,
                   count(*) as count, count(distinct d.title) as titles
            from disruptions d where ${inWindow}
            group by date_trunc('second', d.first_seen_at) order by count desc, second limit ${top}`,
      )

      const topTitles = await rows(
        trx,
        sql`select d.title, count(*) as count,
                   count(distinct date_trunc('day', ${BEGIN} at time zone ${STATS_TIMEZONE})) as days,
                   min(${BEGIN}) as first_begin, max(${BEGIN}) as last_begin
            from disruptions d where ${inWindow}
            group by d.title order by count desc, d.title limit ${top}`,
      )

      // Several disruptions sharing one grouping key = the same event stored
      // more than once (ADR-0015 dedup did not merge them).
      const [groupingClones] = await rows(
        trx,
        sql`select count(*) as keys, coalesce(sum(n), 0) as disruptions, coalesce(max(n), 0) as largest
            from (select count(*) as n from disruptions d where ${inWindow}
                  group by d.grouping_key having count(*) > 1) g`,
      )

      const [versions] = await rows(
        trx,
        sql`select coalesce(sum(v.n), 0) as versions, coalesce(max(v.n), 0) as max_versions_per_disruption
            from (select count(*) as n from disruption_versions dv
                  join disruptions d on d.id = dv.disruption_id
                  where ${inWindow} group by dv.disruption_id) v`,
      )

      const topLines = await rows(
        trx,
        sql`select l.name as line, count(distinct di.disruption_id) as count
            from disruption_impacts di
            join lines l on l.id = di.line_id
            join disruptions d on d.id = di.disruption_id
            where ${inWindow}
            group by l.name order by count desc, l.name limit ${top}`,
      )

      const [references] = await rows(
        trx,
        sql`select count(*) as external_references,
                   count(*) filter (where er.retired_at is not null) as retired
            from external_references er
            join disruptions d on d.id = er.entity_id
            where er.entity_type = 'disruption' and ${inWindow}`,
      )

      const report = {
        window: { from, to, timezone: STATS_TIMEZONE },
        totals,
        byProviderKind: byProvider,
        topDays: perDay,
        topFirstSeenHours: firstSeenBursts,
        firstSeenSeconds: firstSeenGroupStats,
        topFirstSeenSeconds,
        topTitles,
        groupingKeyClones: groupingClones,
        versions,
        externalReferences: references,
        topLines,
      }

      if (args.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
        return
      }

      const out: string[] = []
      out.push(
        `Fenster: ${from.toISOString()} bis ${to.toISOString()} (exklusiv, Zählzeit = coalesce(start_time, first_seen_at))`,
      )
      out.push(
        `Störungen: ${num(totals!.total)} (ohne start_time: ${num(totals!.without_start_time)}, beendet: ${num(totals!.ended)})`,
      )
      out.push(
        `Verschiedene Titel: ${num(totals!.distinct_titles)}, Gruppierungsschlüssel: ${num(totals!.distinct_grouping_keys)}, Inhalts-Hashes: ${num(totals!.distinct_content_hashes)}`,
      )
      out.push(
        `Gruppierungsschlüssel mit mehreren Störungen: ${num(groupingClones!.keys)} Schlüssel, ${num(groupingClones!.disruptions)} Störungen, größter Schlüssel ${num(groupingClones!.largest)}x`,
      )
      out.push(
        `Versionen: ${num(versions!.versions)}, max. pro Störung ${num(versions!.max_versions_per_disruption)}; External-References: ${num(references!.external_references)} (zurückgezogen ${num(references!.retired)})`,
      )
      out.push('\nNach Provider / Art:')
      for (const r of byProvider) {
        out.push(
          `  ${String(r.provider_id)} ${String(r.kind)}${r.is_news ? ' news' : ''}${r.is_stop_change ? ' stop_change' : ''}: ${num(r.count)}`,
        )
      }
      out.push(`\nTage mit den meisten Störungen (Wiener Zeit, Top ${top}):`)
      for (const r of perDay) out.push(`  ${String(r.day)}: ${num(r.count)}`)
      out.push(
        `\nStunden (Wiener Zeit) mit den meisten first_seen_at (Top ${top}) — Bursts deuten auf Bulk-Import:`,
      )
      for (const r of firstSeenBursts) {
        out.push(`  ${String(r.hour)}: ${num(r.count)}`)
      }
      out.push(
        `\nGleiche Sekunde (first_seen_at): ${num(firstSeenGroupStats!.seconds)} verschiedene Sekunden, größte Gruppe ${num(firstSeenGroupStats!.largest)}, Median ${num(firstSeenGroupStats!.median)}; Sekunden mit ≥10 Störungen: ${num(firstSeenGroupStats!.seconds_with_10_or_more)} (zusammen ${num(firstSeenGroupStats!.rows_in_those_seconds)} Störungen)`,
      )
      out.push(`Größte Gruppen (Wiener Zeit, Top ${top}):`)
      for (const r of topFirstSeenSeconds) {
        out.push(`  ${String(r.second)}: ${num(r.count)} Störungen, ${num(r.titles)} Titel`)
      }
      out.push(`\nHäufigste Titel (Top ${top}):`)
      for (const r of topTitles) {
        out.push(`  ${num(r.count)}x über ${num(r.days)} Tag(e): ${JSON.stringify(r.title)}`)
      }
      out.push(`\nBetroffene Linien (Top ${top}):`)
      for (const r of topLines) out.push(`  ${String(r.line)}: ${num(r.count)}`)
      process.stdout.write(`${out.join('\n')}\n`)
    })
  } finally {
    await closeDb(db)
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

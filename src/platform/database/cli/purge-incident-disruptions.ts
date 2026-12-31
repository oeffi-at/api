// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { open } from 'node:fs/promises'

import {
  INCIDENT_PROVIDER_ID,
  INCIDENT_WINDOW,
} from '../../../modules/disruptions/domain/incident-window.js'
import {
  countCandidates,
  exportCandidates,
  purgeBatch,
  summarizeCandidates,
} from '../../../modules/disruptions/incident-purge-repository.js'
import type {
  CandidateSummary,
  PurgeFilter,
} from '../../../modules/disruptions/incident-purge-repository.js'
import { loadConfig } from '../../config/env.js'
import { createLogger } from '../../logging/logger.js'
import { closeDb, createDb } from '../db.js'
import { parsePurgeIncidentDisruptionsArgs } from './purge-incident-disruptions-args.js'

/**
 * `pnpm db:purge-incident-disruptions` — removes the disruptions of the
 * documented June 2024 data incident (domain/incident-window.ts) from the
 * database.
 *
 * Dry run by default: prints the candidates (count, lifetime classes, days,
 * rows in the dependent tables, samples from both ends) and the exact
 * --force command. Deleting needs
 *   --force --expect-count <the number from the dry run> --export <new file>
 * and happens in this order: the count must still match, nothing blocks the
 * run (editorial notices on a candidate), the manifest of every row is
 * written and checked against the count, only then the rows are deleted in
 * batches (one transaction each). A re-run continues where an aborted run
 * stopped — pass a new --export file and the remaining count.
 *
 * Take a database backup first; this is not reversible.
 */

function printSummary(summary: CandidateSummary): void {
  const d = summary.dependents
  const out: string[] = []
  out.push(`Kandidaten: ${summary.total}`)
  out.push(
    `Lebensdauer (deleted_at - first_seen_at): ${Object.entries(summary.byLifetime)
      .map(([label, n]) => `${label}: ${n}`)
      .join(', ')}`,
  )
  out.push('Je Tag (Wiener Zeit):')
  for (const row of summary.byDay) out.push(`  ${row.day}: ${row.count}`)
  out.push(
    `Zeilen in abhängigen Tabellen (werden mit gelöscht): Versionen ${d.versions}, Betroffene Linien ${d.impacts}, Medien ${d.media}, Weiterleitungen ${d.redirects}, Plattform-Archiv ${d.legacyPlatforms}, Bestätigungen ${d.confirmations}, External-References ${d.externalReferences}`,
  )
  out.push(
    `Redaktionelle Hinweise auf Kandidaten: ${d.editorialNotices}${d.editorialNotices > 0 ? ' — --force bricht damit ab' : ''}`,
  )
  out.push('Die ersten Kandidaten:')
  for (const row of summary.firstSample) {
    out.push(`  ${row.firstSeenAt} | ${row.publicId} | ${JSON.stringify(row.title.slice(0, 60))}`)
  }
  out.push('Die letzten Kandidaten:')
  for (const row of summary.lastSample) {
    out.push(`  ${row.firstSeenAt} | ${row.publicId} | ${JSON.stringify(row.title.slice(0, 60))}`)
  }
  process.stdout.write(`${out.join('\n')}\n`)
}

async function main(): Promise<void> {
  const args = parsePurgeIncidentDisruptionsArgs(process.argv.slice(2))
  const config = loadConfig()
  const logger = createLogger(config)
  const db = createDb(config, { max: 2 })
  const filter: PurgeFilter = {
    from: args.from,
    to: args.to,
    maxLifetimeMinutes: args.maxLifetimeMinutes,
  }

  try {
    process.stdout.write(
      `Fenster (first_seen_at, ${INCIDENT_PROVIDER_ID}): ${args.from.toISOString()} bis ${args.to.toISOString()} (exklusiv)` +
        `${args.maxLifetimeMinutes === undefined ? '' : `, nur Lebensdauer unter ${args.maxLifetimeMinutes} min`}` +
        `; Vorfallfenster: ${INCIDENT_WINDOW.from.toISOString()} bis ${INCIDENT_WINDOW.to.toISOString()}\n`,
    )
    const summary = await summarizeCandidates(db, filter)
    printSummary(summary)

    if (!args.force) {
      const lifetimeFlag =
        args.maxLifetimeMinutes === undefined
          ? ''
          : ` --max-lifetime-minutes ${args.maxLifetimeMinutes}`
      process.stdout.write(
        `\nDry-Run, es wurde nichts geändert. Zum Löschen (nach einer Datenbanksicherung):\n` +
          `node --env-file=.env dist/platform/database/cli/purge-incident-disruptions.js` +
          ` --from ${args.from.toISOString()} --to ${args.to.toISOString()}${lifetimeFlag}` +
          ` --expect-count ${summary.total} --export <neue-datei>.ndjson --force\n`,
      )
      return
    }

    // --- --force: every check before the first write.
    if (summary.total !== args.expectCount) {
      throw new Error(
        `abort: --expect-count ${args.expectCount} does not match the ${summary.total} current candidates — nothing was changed`,
      )
    }
    if (summary.dependents.editorialNotices > 0) {
      throw new Error(
        `abort: ${summary.dependents.editorialNotices} editorial notice(s) refer to candidates — nothing was changed`,
      )
    }
    if (summary.total === 0) {
      logger.info('purge-incident-disruptions: nothing to do')
      return
    }

    // The manifest first; 'wx' refuses to overwrite an existing file.
    const file = await open(args.exportPath!, 'wx')
    let exported: { written: number; lastId: number }
    try {
      await file.write(
        `${JSON.stringify({
          type: 'header',
          created_at: new Date().toISOString(),
          provider_id: INCIDENT_PROVIDER_ID,
          from: args.from,
          to: args.to,
          max_lifetime_minutes: args.maxLifetimeMinutes ?? null,
          expected: summary.total,
          dependents: summary.dependents,
        })}\n`,
      )
      exported = await exportCandidates(db, filter, args.batchSize, async (line) => {
        await file.write(`${line}\n`)
      })
      await file.sync()
    } finally {
      await file.close()
    }
    if (exported.written !== summary.total) {
      throw new Error(
        `abort: the manifest has ${exported.written} rows but ${summary.total} were expected — nothing was deleted (manifest: ${args.exportPath})`,
      )
    }
    logger.info(
      { file: args.exportPath, rows: exported.written },
      'purge-incident-disruptions: manifest written',
    )

    // Delete exactly the rows of the manifest: never above its last id (rows
    // created in the window afterwards have higher ids) and never more than
    // the expected count, even across batches.
    const purgeFilter: PurgeFilter = { ...filter, maxId: exported.lastId }
    let processed = 0
    while (processed < summary.total) {
      const removed = await purgeBatch(
        db,
        purgeFilter,
        Math.min(args.batchSize, summary.total - processed),
      )
      if (removed === 0) break
      processed += removed
      logger.info(
        { removed, processed, expected: summary.total },
        'purge-incident-disruptions: batch deleted',
      )
    }

    const remaining = await countCandidates(db, purgeFilter)
    logger.info({ processed, remaining }, 'purge-incident-disruptions: done')
    if (remaining > 0) {
      throw new Error(
        `abort: ${remaining} manifest candidate(s) remain after deleting ${processed} — re-run with a new --export file and --expect-count ${remaining}`,
      )
    }
    process.stdout.write(
      `\nFertig: ${processed} Störungen gelöscht, ${remaining} Kandidaten verbleiben. Manifest: ${args.exportPath}\n` +
        `Nächste Schritte: VACUUM (ANALYZE) auf disruptions, disruption_versions, disruption_impacts, disruption_redirects, external_references; ` +
        `danach analyze-disruption-volume --month 2024-06 und die Statistik prüfen (Cache läuft nach der TTL ab).\n`,
    )
  } finally {
    await closeDb(db)
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

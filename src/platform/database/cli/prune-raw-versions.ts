// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import {
  pruneRawVersions,
  RAW_RETENTION_DAYS,
  rawVersionsUsage,
} from '../../../modules/disruptions/raw-versions-repository.js'
import { loadConfig } from '../../config/env.js'
import { createLogger } from '../../logging/logger.js'
import { closeDb, createDb } from '../db.js'

/**
 * `pnpm db:prune-raw-versions` — clears the stored feed objects
 * (`disruption_versions.raw`, ADR-0052) older than the retention period.
 * The versions themselves stay. Default is a dry run that prints how many
 * versions carry a feed object and how much storage they take; `--force`
 * clears. `--days <n>` overrides the retention (default 365). Safe to run
 * repeatedly, e.g. monthly.
 */

function parseDays(argv: string[]): number {
  const index = argv.indexOf('--days')
  if (index === -1) return RAW_RETENTION_DAYS
  const days = Number(argv[index + 1])
  if (!Number.isInteger(days) || days < 1) {
    throw new Error('--days erwartet eine ganze Zahl ab 1')
  }
  return days
}

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`

async function main(): Promise<void> {
  const force = process.argv.includes('--force')
  const days = parseDays(process.argv)
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
  const config = loadConfig()
  const logger = createLogger(config)
  const db = createDb(config, { max: 2 })

  try {
    const usage = await rawVersionsUsage(db, cutoff)
    console.log(
      `Rohdaten: ${usage.withRaw} Versionen, ${megabytes(usage.totalBytes)}. ` +
        `Älter als ${days} Tage: ${usage.prunable} Versionen, ${megabytes(usage.prunableBytes)}.`,
    )
    if (!force) {
      console.log('Dry-Run: nichts geändert. Mit --force löschen.')
      return
    }
    const cleared = await pruneRawVersions(db, cutoff)
    logger.info({ cleared, days }, 'prune-raw-versions: done')
    console.log(`Gelöscht: Rohdaten von ${cleared} Versionen.`)
  } finally {
    await closeDb(db)
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})

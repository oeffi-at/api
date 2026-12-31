// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { mergeWordIdenticalFollowUps } from '../../../modules/disruptions/follow-up-merge-repository.js'
import type { FollowUpMergeResult } from '../../../modules/disruptions/follow-up-merge-repository.js'
import { loadConfig } from '../../config/env.js'
import { createLogger } from '../../logging/logger.js'
import { closeDb, createDb } from '../db.js'

/**
 * `pnpm db:merge-word-identical-follow-ups` — folds the backlog of
 * word-identical follow-up messages into their oldest Disruption (Nachtrag
 * 2026-11 zu ADR-0024/ADR-0037). Since the import resumes such re-issues by
 * itself now (domain/word-identical-resumption.ts), this is for the chains
 * that were already split before: e.g. 26E Donaufelder Straße, one
 * Disruption per day since 14.09.
 *
 * Default is a dry run: prints every chain that WOULD be merged, then rolls
 * back. `--force` commits. `--json` prints the plan as JSON instead of the
 * readable table (to hand it on for review).
 */

class DryRunRollback extends Error {
  constructor() {
    super('dry run rollback')
    this.name = 'DryRunRollback'
  }
}

const viennaDate = new Intl.DateTimeFormat('de-AT', {
  timeZone: 'Europe/Vienna',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
})

function printReport(result: FollowUpMergeResult, force: boolean): void {
  const lines: string[] = []
  lines.push(
    force
      ? `Zusammengeführt: ${result.merged} Folgemeldungen in ${result.chains.length} Ketten.`
      : `Dry-Run: ${result.merged} Folgemeldungen in ${result.chains.length} Ketten würden zusammengeführt (${result.examined} Kandidaten geprüft).`,
  )
  const night = result.chains.filter((c) => c.nightLine)
  if (night.length > 0) {
    lines.push(`Davon mit Nachtlinie (bitte prüfen): ${night.length}`)
  }
  for (const chain of result.chains) {
    const from = viennaDate.format(new Date(chain.firstSeenAt))
    const to = viennaDate.format(new Date(chain.lastFollowUpAt))
    lines.push('')
    lines.push(
      `${chain.nightLine ? '[N] ' : ''}${chain.lineNames.join('/') || '–'} · ${chain.title.replace(/\s+/g, ' ')}`,
    )
    lines.push(
      `  ${chain.canonicalPublicId} ← ${chain.followUpPublicIds.length} Folgemeldungen, ${from}–${to}, zuletzt ${chain.status === 'active' ? 'aktiv' : 'beendet'}`,
    )
  }
  console.log(lines.join('\n'))
}

async function main(): Promise<void> {
  const force = process.argv.includes('--force')
  const json = process.argv.includes('--json')
  const config = loadConfig()
  const logger = createLogger(config)
  const db = createDb(config, { max: 2 })

  try {
    logger.info(
      { host: config.DB_HOST, database: config.DB_NAME, dryRun: !force },
      'merge-word-identical-follow-ups: starting',
    )
    await db
      .transaction()
      .execute(async (trx) => {
        const result = await mergeWordIdenticalFollowUps(trx, { providerId: 'wiener-linien' })
        if (json) {
          console.log(JSON.stringify(result, null, 2))
        } else {
          printReport(result, force)
        }
        if (!force) {
          // Same as merge-duplicate-disruptions: the dry run runs the exact
          // code --force would, inside a transaction that is rolled back.
          throw new DryRunRollback()
        }
      })
      .catch((err: unknown) => {
        if (!(err instanceof DryRunRollback)) throw err
      })
    if (!force) {
      logger.info('merge-word-identical-follow-ups: dry run only — pass --force to apply')
    }
  } finally {
    await closeDb(db)
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

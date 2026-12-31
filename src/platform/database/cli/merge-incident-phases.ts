// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { NEWS_SCOPE_CATEGORY_IDS } from '../../../modules/disruptions/disruptions-repository.js'
import { mergeIncidentPhases } from '../../../modules/disruptions/incident-phase-merge-repository.js'
import type { IncidentPhaseMergeResult } from '../../../modules/disruptions/incident-phase-merge-repository.js'
import { loadConfig } from '../../config/env.js'
import { createLogger } from '../../logging/logger.js'
import { closeDb, createDb } from '../db.js'

/**
 * `pnpm db:merge-incident-phases` — folds the backlog of incident phases into
 * one Disruption per incident (Nachtrag 2026-11-20 zu ADR-0040). Since the
 * import folds a phase as soon as it ends, this is for the incidents that
 * were already split before: e.g. „12: Verkehrsunfall“ on 20.11.2026, one
 * page per phase. Same code and same rule as the import
 * (domain/incident-phase-merge.ts); the backlog also folds incidents whose
 * phases have all ended (into the last phase).
 *
 * Default is a dry run: prints every incident that WOULD be merged, then
 * rolls back. `--force` commits. `--json` prints the plan as JSON instead of
 * the readable list (to hand it on for review).
 */

class DryRunRollback extends Error {
  constructor() {
    super('dry run rollback')
    this.name = 'DryRunRollback'
  }
}

const viennaDateTime = new Intl.DateTimeFormat('de-AT', {
  timeZone: 'Europe/Vienna',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
})

function printReport(result: IncidentPhaseMergeResult, force: boolean): void {
  const incidents = result.merges.length
  const lines: string[] = [
    force
      ? `Zusammengeführt: ${result.merged} Phasen in ${incidents} Vorfällen.`
      : `Dry-Run: ${result.merged} Phasen in ${incidents} Vorfällen würden zusammengeführt (${result.examined} Kandidaten geprüft).`,
  ]
  for (const merge of result.merges) {
    const start = merge.startTime === null ? '–' : viennaDateTime.format(new Date(merge.startTime))
    lines.push('')
    lines.push(
      `${start} · ${merge.lineNames.join('/') || '–'} · ${merge.title.replace(/\s+/g, ' ')} (${merge.kind})`,
    )
    lines.push(
      `  ${merge.survivorPublicId} ← ${merge.foldedPublicIds.join(', ')}, zuletzt ${merge.status === 'active' ? 'aktiv' : 'beendet'}`,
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
      'merge-incident-phases: starting',
    )
    await db
      .transaction()
      .execute(async (trx) => {
        const result = await mergeIncidentPhases(trx, {
          providerId: 'wiener-linien',
          newsCategoryIds: NEWS_SCOPE_CATEGORY_IDS,
          scope: { mode: 'backlog' },
        })
        if (json) {
          console.log(JSON.stringify(result, null, 2))
        } else {
          printReport(result, force)
        }
        if (!force) {
          // Same as the other merge CLIs: the dry run runs the exact code
          // --force would, inside a transaction that is rolled back.
          throw new DryRunRollback()
        }
      })
      .catch((err: unknown) => {
        if (!(err instanceof DryRunRollback)) throw err
      })
    if (!force) {
      logger.info('merge-incident-phases: dry run only — pass --force to apply')
    }
  } finally {
    await closeDb(db)
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { NEWS_SCOPE_CATEGORY_IDS } from '../../../modules/disruptions/disruptions-repository.js'
import { assignIncidents } from '../../../modules/disruptions/incident-repository.js'
import type { IncidentAssignmentResult } from '../../../modules/disruptions/incident-repository.js'
import { loadConfig } from '../../config/env.js'
import { createLogger } from '../../logging/logger.js'
import { closeDb, createDb } from '../db.js'

/**
 * `pnpm db:assign-incidents` — groups the backlog of messages of one event
 * into incidents (ADR-0047). The import assigns new messages itself; this is
 * for everything imported before. Same code and same rule as the import
 * (domain/incidents.ts). It only sets `disruptions.incident_id` and fills the
 * `incidents` table — no disruption, history or slug is changed, and
 * `--force` can be repeated (it finds nothing new the second time).
 *
 * Default is a dry run: prints every incident that WOULD be created, then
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

function printReport(result: IncidentAssignmentResult, force: boolean): void {
  const lines: string[] = [
    force
      ? `Zugeordnet: ${result.reassigned} Meldungen, ${result.created} neue Vorfälle, ${result.dissolved} aufgelöst.`
      : `Dry-Run: ${result.reassigned} Meldungen würden zugeordnet, ${result.created} neue Vorfälle, ${result.dissolved} aufgelöst (${result.examined} Kandidaten geprüft).`,
  ]
  for (const incident of result.incidents) {
    lines.push('')
    lines.push(
      `${viennaDateTime.format(new Date(incident.startTime))} · ${incident.title} · ${incident.publicId}${incident.isNew ? '' : ' (bestehend)'}`,
    )
    for (const member of incident.members) {
      lines.push(
        `  ${member.publicId} · ${member.lineNames.join('/') || '–'} · ${member.title.replace(/\s+/g, ' ')}`,
      )
    }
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
      'assign-incidents: starting',
    )
    await db
      .transaction()
      .execute(async (trx) => {
        const result = await assignIncidents(trx, {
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
          // Same as the other maintenance CLIs: the dry run runs the exact
          // code --force would, inside a transaction that is rolled back.
          throw new DryRunRollback()
        }
      })
      .catch((err: unknown) => {
        if (!(err instanceof DryRunRollback)) throw err
      })
    if (!force) {
      logger.info('assign-incidents: dry run only — pass --force to apply')
    }
  } finally {
    await closeDb(db)
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

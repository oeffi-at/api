// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import {
  listCampaigns,
  markCampaign,
  planCampaign,
  unmarkCampaign,
} from '../../../modules/disruptions/campaign-repository.js'
import { loadConfig } from '../../config/env.js'
import { closeDb, createDb } from '../db.js'
import { buildConfirmedArgs, shouldPromptInteractively } from './interactive-cli.js'

/**
 * `pnpm db:mark-campaign` — marks a text as a campaign (ADR-0050), e.g.
 * „Kein Platz für Gewalt“: the API then reports every disruption with that
 * text as `is_campaign`, earlier ones and later repetitions too.
 *
 *   --id <slug>          the disruption whose text to mark (dry run)
 *   --id <slug> --force  mark it
 *   --id <slug> --undo --force  take the mark back
 *   --list               show all marked texts
 *
 * Without arguments in a terminal it asks interactively and confirms with JA.
 */

function readId(argv: string[]): string {
  const index = argv.indexOf('--id')
  const id = index === -1 ? undefined : argv[index + 1]
  if (!id || id.startsWith('--')) {
    throw new Error('mark-campaign braucht --id <Störungs-ID> oder --list')
  }
  return id
}

const viennaDate = new Intl.DateTimeFormat('de-AT', {
  timeZone: 'Europe/Vienna',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
})

async function main(): Promise<void> {
  const supplied = process.argv.slice(2)
  const argv = shouldPromptInteractively(supplied)
    ? await buildConfirmedArgs(async (prompt) => {
        const id = await prompt.ask('Störungs-ID (Slug) mit dem Aktionstext: ')
        const undo = (await prompt.ask('Kennzeichnung zurücknehmen? (j/N): ')).toLowerCase() === 'j'
        return ['--id', id, ...(undo ? ['--undo'] : []), '--force']
      })
    : supplied

  const config = loadConfig()
  const db = createDb(config, { max: 1 })
  try {
    if (argv.includes('--list')) {
      const all = await listCampaigns(db)
      console.log(
        all.length === 0
          ? 'Keine Texte als Aktion gekennzeichnet.'
          : all
              .map((c) => `${viennaDate.format(c.markedAt)} · ${c.providerId} · ${c.title}`)
              .join('\n'),
      )
      return
    }
    const undo = argv.includes('--undo')
    const force = argv.includes('--force')
    const plan = await planCampaign(db, readId(argv))
    const lines = [
      `Text: ${plan.title}`,
      `Schlüssel: ${plan.titleKey} (${plan.providerId})`,
      `Bereits gekennzeichnet: ${plan.alreadyMarked ? 'ja' : 'nein'}`,
      `Störungen mit diesem Text: ${plan.matching.length}`,
      ...plan.matching.map(
        (m) => `  ${viennaDate.format(m.firstSeenAt)} · ${m.publicId} · ${m.status}`,
      ),
    ]
    console.log(lines.join('\n'))
    if (!force) {
      console.log(
        `\nDry-Run: nichts geändert. Mit --force ${undo ? 'Kennzeichnung zurücknehmen' : 'als Aktion kennzeichnen'}.`,
      )
      return
    }
    if (undo) {
      await unmarkCampaign(db, plan)
      console.log('\nKennzeichnung zurückgenommen.')
    } else {
      await markCampaign(db, plan)
      console.log('\nAls Aktion gekennzeichnet.')
    }
  } finally {
    await closeDb(db)
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { confirm, input, select, Separator } from '@inquirer/prompts'
import type { Kysely } from 'kysely'
import { styleText } from 'node:util'

import pkg from '../../../../package.json' with { type: 'json' }
import { loadConfig } from '../../config/env.js'
import { closeDb, createDb } from '../db.js'
import type { DB } from '../types.js'
import { loadMaintenanceEnv } from './oeffi-cli/env-file.js'
import {
  findDisruptions,
  formatCandidate,
  formatInspection,
  inspectDisruption,
} from './oeffi-cli/inspect.js'
import { editorialNoticesMenu } from './oeffi-cli/notices.js'
import { formatStatus, loadStatus } from './oeffi-cli/status.js'
import { runTool } from './oeffi-cli/tools.js'

/**
 * `pnpm cli` / `node dist/platform/database/cli/oeffi-cli.js` — interactive
 * maintenance menu (issue #40).
 *
 * Easy mode (default) only offers what cannot destroy data: editorial
 * notices (whose hard delete still needs an exact JA) and read-only views
 * of the machine translations. Advanced mode (`--advanced`, or from the
 * menu after a warning) starts the existing maintenance CLIs, each with its
 * own dry-run default and confirmation — oeffi-cli adds no write logic of
 * its own there. `reset-disruptions` (TRUNCATE) is deliberately not offered.
 *
 * The menu loads the environment file itself (env-file.ts), opens
 * with the read-only status (status.ts) and can inspect a disruption
 * (inspect.ts) instead of a hand-written SQL script per question.
 */

interface AdvancedTool {
  name: string
  label: string
  description: string
  /** Tools without their own assistant: run as dry run first, then offer --force. */
  dryRunThenForce?: boolean
  /** Applies immediately without a dry run — confirmed here before starting. */
  confirmFirst?: boolean
}

const ADVANCED_TOOLS: AdvancedTool[] = [
  {
    name: 'translations',
    label: 'Übersetzungen ändern',
    description:
      'Markieren, unterdrücken, ersetzen, neu übersetzen, zurücksetzen (Assistent mit Vorschau und JA).',
  },
  {
    name: 'mark-campaign',
    label: 'Text als Aktion kennzeichnen',
    description:
      'Etwa „Kein Platz für Gewalt“ (ADR-0050). Reversibel, wirkt sofort. Assistent mit JA.',
  },
  {
    name: 'set-monitor-station-visibility',
    label: 'Station im Abfahrtsmonitor aus-/einblenden',
    description: 'Reversibel. Assistent mit JA-Bestätigung.',
  },
  {
    name: 'reset-disruption-history',
    label: 'Updates einer Störung zurücksetzen',
    description: 'Löscht die Versionshistorie einer Störung. Assistent mit Dry-Run und JA.',
  },
  {
    name: 'report-contaminated-disruptions',
    label: 'Vermischte Störungen finden (nur lesen)',
    description: 'Report mit Segmenten, Mitgliedern und Dry-Run-Befehl (ADR-0037).',
  },
  {
    name: 'rewind-contaminated-disruption',
    label: 'Vermischte Störung zurückspulen',
    description: 'Schreibt Inhalt zurück und zieht External-IDs zurück. Assistent mit Dry-Run.',
  },
  {
    name: 'split-diverged-disruptions',
    label: 'Auseinandergelaufene Störungsgruppen trennen',
    description: 'Jeder Fall braucht eine Prüfung (ADR-0029). Assistent mit Dry-Run.',
  },
  {
    name: 'reclassify-disruptions',
    label: 'Störungen neu klassifizieren',
    description: 'Nach einer Regeländerung. Erst Dry-Run, danach optional anwenden.',
    dryRunThenForce: true,
  },
  {
    name: 'merge-duplicate-disruptions',
    label: 'Doppelte Störungen zusammenführen',
    description: 'Erst Dry-Run, danach optional anwenden.',
    dryRunThenForce: true,
  },
  {
    name: 'merge-word-identical-follow-ups',
    label: 'Wortgleiche Folgemeldungen zusammenführen',
    description: 'Täglich neu ausgestellte Hinweise in die älteste Störung legen. Erst Dry-Run.',
    dryRunThenForce: true,
  },
  {
    name: 'merge-incident-phases',
    label: 'Phasen eines Vorfalls zusammenführen',
    description: 'Je Vorfall eine Störung statt einer pro Phase (ADR-0040). Erst Dry-Run.',
    dryRunThenForce: true,
  },
  {
    name: 'assign-incidents',
    label: 'Meldungen zu Vorfällen zuordnen',
    description:
      'Meldungen eines Ereignisses unter einem Vorfall bündeln (ADR-0047). Erst Dry-Run.',
    dryRunThenForce: true,
  },
  {
    name: 'backfill-news-media',
    label: 'News-Bilder nachladen',
    description: 'Lädt Bilder erneut und schreibt description_html. Erst Dry-Run.',
    dryRunThenForce: true,
  },
  {
    name: 'backfill-grouping-key-v2',
    label: 'Gruppierungsschlüssel auf v2 umstellen',
    description: 'Einmalig nach ADR-0037. Erst Dry-Run, danach optional anwenden.',
    dryRunThenForce: true,
  },
  {
    name: 'migrate',
    label: 'Datenbank-Migrationen ausführen',
    description: 'Wendet ausstehende Migrationen sofort an (kein Dry-Run).',
    confirmFirst: true,
  },
]

function say(text = ''): void {
  process.stdout.write(`${text}\n`)
}

async function translationsMenu(): Promise<void> {
  for (;;) {
    const choice = await select<'status' | 'flagged' | 'suppressed' | 'disruption' | 'back'>({
      message: 'Übersetzungen (nur lesen)',
      choices: [
        { name: 'Status und Verbrauch', value: 'status' },
        { name: 'Gemeldete Übersetzungen', value: 'flagged' },
        { name: 'Unterdrückte Übersetzungen', value: 'suppressed' },
        { name: 'Übersetzungen einer Störung', value: 'disruption' },
        new Separator(),
        { name: 'Zurück', value: 'back' },
      ],
    })
    if (choice === 'back') return
    if (choice === 'status') {
      await runTool('translations', ['status'])
    } else if (choice === 'disruption') {
      const publicId = await input({ message: 'Störungs-ID (public_id):' })
      if (publicId.trim()) await runTool('translations', ['show', '--disruption', publicId.trim()])
    } else {
      await runTool('translations', ['list', '--quality', choice])
    }
  }
}

async function showStatus(
  db: Kysely<DB>,
  envFile: string | null,
  redisConfigured: boolean,
): Promise<void> {
  try {
    const snapshot = await loadStatus(db, {
      now: new Date(),
      appVersion: pkg.version,
      envFile,
      redisConfigured,
    })
    say(`\n${formatStatus(snapshot)}\n`)
  } catch (error) {
    say(
      styleText(
        'red',
        `Status nicht lesbar: ${error instanceof Error ? error.message : String(error)}`,
      ),
    )
  }
}

async function inspectMenu(db: Kysely<DB>): Promise<void> {
  for (;;) {
    const query = await input({
      message:
        'Störung suchen (ID, Code aus dem Slug, Vorfall-ID, alte ID oder Wörter im Titel; leer = zurück):',
    })
    if (!query.trim()) return
    const candidates = await findDisruptions(db, query)
    if (candidates.length === 0) {
      say('Nichts gefunden.')
      continue
    }
    let id = candidates[0]!.id
    if (candidates.length > 1) {
      const choice = await select<number | 'back'>({
        message: `${candidates.length} Treffer`,
        pageSize: 15,
        choices: [
          ...candidates.map((c) => ({ name: formatCandidate(c), value: c.id })),
          new Separator(),
          { name: 'Zurück', value: 'back' as const },
        ],
      })
      if (choice === 'back') continue
      id = choice
    }
    say(`\n${formatInspection(await inspectDisruption(db, id))}\n`)
  }
}

async function runAdvancedTool(tool: AdvancedTool): Promise<void> {
  say(`\n${tool.label}: ${tool.description}`)
  if (tool.confirmFirst && !(await confirm({ message: 'Jetzt ausführen?', default: false }))) {
    return
  }
  if (!tool.dryRunThenForce) {
    const code = await runTool(tool.name)
    say(code === 0 ? '✔ Beendet.' : `✖ Beendet mit Fehlercode ${code}.`)
    return
  }

  say('Dry-Run (es wird nichts geschrieben):\n')
  const dryRun = await runTool(tool.name)
  if (dryRun !== 0) {
    say(`✖ Dry-Run mit Fehlercode ${dryRun} beendet – nichts angewendet.`)
    return
  }
  const answer = await input({
    message:
      'Ergebnis oben prüfen. Zum tatsächlichen Anwenden JA eingeben (alles andere bricht ab):',
  })
  if (answer.trim() !== 'JA') {
    say('Abgebrochen – nichts angewendet.')
    return
  }
  const code = await runTool(tool.name, ['--force'])
  say(code === 0 ? '✔ Angewendet.' : `✖ Beendet mit Fehlercode ${code}.`)
}

async function advancedMenu(): Promise<void> {
  say(styleText('yellow', '\nAdvanced: Diese Werkzeuge können Daten verändern.'))
  for (;;) {
    const choice = await select<AdvancedTool | 'back'>({
      message: 'Advanced – Wartungswerkzeuge',
      pageSize: 12,
      choices: [
        ...ADVANCED_TOOLS.map((tool) => ({
          name: tool.label,
          value: tool,
          description: tool.description,
        })),
        new Separator(),
        { name: 'Zurück', value: 'back' as const },
      ],
    })
    if (choice === 'back') return
    await runAdvancedTool(choice)
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const advancedOnly = argv.includes('--advanced')
  if (!process.stdin.isTTY || !process.stdout.isTTY || argv.some((a) => a !== '--advanced')) {
    process.stderr.write(
      'oeffi-cli ist interaktiv und braucht ein Terminal (einzige Option: --advanced).\n' +
        'Für Skripte die einzelnen Wartungs-CLIs verwenden, siehe docs/DEPLOYMENT.md.\n',
    )
    process.exitCode = 1
    return
  }

  // environment file (env-file.ts), unless already set — the
  // started maintenance CLIs inherit it, Azure values included.
  const envFile = loadMaintenanceEnv()
  // Fails fast on a missing/invalid DB_* setting before the first menu.
  const config = loadConfig()
  const db = createDb(config, { max: 1 })
  try {
    if (advancedOnly) {
      await advancedMenu()
      return
    }
    await showStatus(db, envFile, Boolean(config.REDIS_URL))
    for (;;) {
      const choice = await select<
        'status' | 'inspect' | 'notices' | 'translations' | 'advanced' | 'exit'
      >({
        message: 'öffi.at – Wartung',
        choices: [
          {
            name: 'Status',
            value: 'status',
            description: 'Importe, Quellen, Warnungen (nur lesen)',
          },
          {
            name: 'Störung untersuchen',
            value: 'inspect',
            description: 'Versionen, Quell-IDs, Vorfall, Weiterleitungen (nur lesen)',
          },
          { name: 'Redaktionelle Hinweise', value: 'notices' },
          { name: 'Übersetzungen ansehen', value: 'translations' },
          new Separator(),
          {
            name: 'Advanced …',
            value: 'advanced',
            description: 'Wartungswerkzeuge, die Daten verändern können',
          },
          { name: 'Beenden', value: 'exit' },
        ],
      })
      if (choice === 'exit') return
      if (choice === 'status') await showStatus(db, envFile, Boolean(config.REDIS_URL))
      if (choice === 'inspect') await inspectMenu(db)
      if (choice === 'notices') await editorialNoticesMenu(db)
      if (choice === 'translations') await translationsMenu()
      if (
        choice === 'advanced' &&
        (await confirm({
          message: 'Der Advanced-Bereich kann Daten verändern. Fortfahren?',
          default: false,
        }))
      ) {
        await advancedMenu()
      }
    }
  } finally {
    await closeDb(db)
  }
}

main().catch((error: unknown) => {
  // Ctrl+C in a prompt — a normal way to leave, not an error.
  if (error instanceof Error && error.name === 'ExitPromptError') {
    process.stdout.write('\n')
    return
  }
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { loadConfig } from '../../config/env.js'
import { createLogger } from '../../logging/logger.js'
import { closeDb, createDb } from '../db.js'
import { buildConfirmedArgs, shouldPromptInteractively } from './interactive-cli.js'

function readStationId(argv: string[]): number {
  const index = argv.indexOf('--station-id')
  const raw = index === -1 ? undefined : argv[index + 1]
  const id = Number(raw)
  if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(id)) {
    throw new Error('set-monitor-station-visibility requires --station-id <positive integer>')
  }
  return id
}

async function main(): Promise<void> {
  const suppliedArgv = process.argv.slice(2)
  const argv = shouldPromptInteractively(suppliedArgv)
    ? await buildConfirmedArgs(async (prompt) => {
        const stationId = await prompt.ask('Monitor-Stations-ID: ')
        const visibility = (await prompt.ask('Aktion (hidden/visible): ')).toLowerCase()
        return ['--station-id', stationId, `--${visibility}`]
      })
    : suppliedArgv
  const stationId = readStationId(argv)
  const hidden = argv.includes('--hidden')
  const visible = argv.includes('--visible')
  if (hidden === visible) {
    throw new Error('Specify exactly one of --hidden or --visible')
  }

  const config = loadConfig()
  const logger = createLogger(config)
  const db = createDb(config, { max: 1 })
  try {
    const station = await db
      .updateTable('monitor_stations')
      .set({ manually_hidden: hidden })
      .where('id', '=', stationId)
      .returning(['id', 'name', 'manually_hidden'])
      .executeTakeFirst()
    if (!station) {
      throw new Error(`No monitor station found with id ${stationId}`)
    }
    logger.info(
      { stationId: station.id, name: station.name, hidden: station.manually_hidden },
      'monitor station visibility override updated',
    )
  } finally {
    await closeDb(db)
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})

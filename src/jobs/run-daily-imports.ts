// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { runWienerLinienStaticImport } from './import-wiener-linien-static.js'
import { runWienerLinienMonitorStaticImport } from './import-wiener-linien-monitor-static.js'
import { reportImportHealth } from './report-import-health.js'
import { runTimetableImport } from './import-timetable.js'
import { runMvoStationsImport } from './import-mvo-stations.js'

/**
 * `pnpm job:import:daily` — combines the low-frequency jobs (static
 * line/stop network data, Abfahrtsmonitor stop directory, timetable) into a single
 * process, like run-frequent-imports.ts. All of them are already
 * daily/weekly-is-plenty jobs on their own (see each job file's doc
 * comment), so combining them into one daily run changes nothing about
 * their intended cadence.
 */
function elapsedSeconds(startedAt: number): string {
  return ((performance.now() - startedAt) / 1000).toFixed(1)
}

async function main(): Promise<void> {
  const jobs: Array<[string, () => Promise<void>]> = [
    ['wiener-linien-static', runWienerLinienStaticImport],
    ['wiener-linien-monitor-static', runWienerLinienMonitorStaticImport],
    // After the Wiener Linien directory, whose rows win (ADR-0057). Off
    // unless MVO_STATIONS_ENABLED.
    ['mvo-stations', runMvoStationsImport],
    // After the directory: the timetable links its stops to those stations (ADR-0055).
    ['timetable', runTimetableImport],
  ]

  // Start und Ende je Teiljob, weil die Teiljobs selbst oft erst am Ende
  // loggen: ohne diese Zeilen sieht ein laufender Monitor-Static-Import nach
  // einer Meldung des Static-Imports wie ein hängender Prozess aus.
  let failed = false
  for (const [name, run] of jobs) {
    const startedAt = performance.now()
    console.log(`[run-daily-imports] starting ${name}`)
    try {
      await run()
      console.log(`[run-daily-imports] finished ${name} in ${elapsedSeconds(startedAt)}s`)
    } catch (err: unknown) {
      failed = true
      console.error(`[run-daily-imports] ${name} failed after ${elapsedSeconds(startedAt)}s:`, err)
    }
  }

  // Nach allen Teiljobs, nicht in ihnen: eine Mail je Lauf statt vier,
  // und sie sieht den Gesamtzustand (ADR-0022). Meldet nie einen einzelnen
  // Aussetzer — erst, wenn eine Quelle auch beim wiederholten Abruf nichts
  // liefert. Ohne NOTIFY_TRANSPORT ein No-Op.
  console.log('[run-daily-imports] starting import health report')
  await reportImportHealth()

  if (failed) {
    process.exitCode = 1
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

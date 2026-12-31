// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { runWienerLinienTrafficImport } from './import-wiener-linien.js'
import { runWienerLinienNewsImport } from './import-wiener-linien-news.js'
import { runOebbImport } from './import-oebb.js'
import { runWeatherFetch } from './fetch-weather.js'
import { warmDisruptionCache } from '../platform/cache/warm-up.js'
import { loadConfig } from '../platform/config/env.js'
import { createLogger } from '../platform/logging/logger.js'
import { reportImportHealth } from './report-import-health.js'
import { runDisruptionTranslation } from './translate-disruptions.js'

/**
 * `pnpm job:import:frequent` — combines the four short-cadence jobs
 * (WL traffic, WL news, ÖBB, weather), plus the optional machine-
 * translation step (ADR-0034), into a single process. One entry
 * in the scheduler is enough.
 *
 * Each sub-import already guards itself with its own Postgres advisory
 * lock (see wiener-linien-lock-keys.ts / oebb-lock-keys.ts) and opens/closes
 * its own short-lived db connection — nothing here needs to coordinate
 * that, it just calls them one after another. Deliberately isolated with
 * try/catch per job: one provider being down (e.g. ÖBB's feed erroring)
 * must not skip the others. The overall process exit code reflects
 * whether *any* sub-job failed, so a scheduler that watches exit codes still surfaces problems.
 */
async function main(): Promise<void> {
  const jobs: Array<[string, () => Promise<void>]> = [
    ['wiener-linien-traffic', runWienerLinienTrafficImport],
    ['wiener-linien-news', runWienerLinienNewsImport],
    ['oebb', runOebbImport],
    ['weather', runWeatherFetch],
    // After the imports, so new texts are translated in the same tick.
    // A no-op unless TRANSLATION_ENABLED (ADR-0034); a provider outage
    // never throws, so this step cannot fail the imports above.
    ['translate-disruptions', runDisruptionTranslation],
  ]

  let failed = false
  for (const [name, run] of jobs) {
    try {
      await run()
    } catch (err: unknown) {
      failed = true
      console.error(`[run-frequent-imports] ${name} failed:`, err)
    }
  }

  // Einmal je Lauf, nachdem alle Teilimporte den Cache invalidiert haben:
  // der erste Besucher soll keine kalte Störungsliste abbekommen. No-op ohne
  // CACHE_WARMUP_URL/REDIS_URL, wirft nie.
  try {
    const config = loadConfig()
    await warmDisruptionCache(config, createLogger(config))
  } catch (err: unknown) {
    console.error('[run-frequent-imports] cache warm-up failed:', err)
  }

  // Nach allen Teiljobs, nicht in ihnen: eine Mail je Lauf statt vier,
  // und sie sieht den Gesamtzustand (ADR-0022). Meldet nie einen einzelnen
  // Aussetzer — erst, wenn eine Quelle auch beim wiederholten Abruf nichts
  // liefert. Ohne NOTIFY_TRANSPORT ein No-Op.
  await reportImportHealth()

  if (failed) {
    process.exitCode = 1
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

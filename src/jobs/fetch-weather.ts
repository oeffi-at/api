// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { pathToFileURL } from 'node:url'

import { bumpCacheNamespaces } from '../platform/cache/job-cache.js'
import { loadConfig } from '../platform/config/env.js'
import { closeDb, createDb } from '../platform/database/db.js'
import { createLogger } from '../platform/logging/logger.js'
import { GeoSphereWeatherProvider } from '../providers/geosphere/geosphere-client.js'
import { runWeatherRefreshJob } from './refresh-weather.js'

/**
 * `pnpm job:weather` — GeoSphere current-temperature refresh, exactly the
 * command name the original rebuild plan's "Importsystem" section
 * anticipated. Standalone CLI entrypoint invoked on a schedule
 * (recommended cadence: every 10 minutes, matching the TAWES dataset's own
 * update interval), mirroring import-wiener-linien.ts's structure — no
 * advisory lock, since this job is a single idempotent upsert on one row,
 * matching legacy's own fetch_weather.php ("eigene, kleine Verbindung
 * ohne Transaktion"). Also imported by run-frequent-imports.ts (see
 * import-wiener-linien.ts for why `main` is exported under a unique,
 * guarded name).
 */
export async function runWeatherFetch(): Promise<void> {
  const config = loadConfig()
  const logger = createLogger(config)
  const db = createDb(config, { max: 2 })

  try {
    const outcome = await runWeatherRefreshJob({
      db,
      logger,
      provider: new GeoSphereWeatherProvider({
        baseUrl: config.GEOSPHERE_BASE_URL,
        connectTimeoutMs: config.HTTP_CONNECT_TIMEOUT_MS,
        totalTimeoutMs: config.HTTP_TOTAL_TIMEOUT_MS,
        maxBytes: config.HTTP_MAX_RESPONSE_BYTES,
      }),
      stationId: config.GEOSPHERE_STATION_ID,
    })

    // Wetter steckt ausschliesslich in GET /v1/context — und dessen
    // `sources[]` aendert sich auch bei einem gescheiterten Versuch.
    // Ohne REDIS_URL ein No-Op.
    await bumpCacheNamespaces(config, logger, ['context'])

    if (outcome !== 'success') {
      process.exitCode = 1
    }
  } finally {
    await closeDb(db)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runWeatherFetch().catch((err: unknown) => {
    console.error(err)
    process.exitCode = 1
  })
}

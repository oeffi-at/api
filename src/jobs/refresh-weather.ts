// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'
import type { Logger } from 'pino'

import type { WeatherProvider } from '../modules/weather/provider.js'
import { storeWeatherFailure, storeWeatherSuccess } from '../modules/weather/weather-repository.js'
import {
  recordSourceError,
  recordSourceStale,
  recordSourceSuccess,
} from '../modules/source-health/source-status.js'
import type { DB } from '../platform/database/types.js'

/**
 * Orchestration for the GeoSphere weather refresh — port of
 * `WeatherService::refresh()` (legacy WeatherService.php).
 * Fail-safe by construction: a GeoSphere outage degrades this source's own
 * status only, never throws past this function, and never touches
 * `disruptions`/`import_runs` — same isolation legacy's standalone
 * fetch_weather.php cron already had ("eigene, kleine Verbindung ohne
 * Transaktion").
 */

const WEATHER_SOURCE = 'weather'
const DEFAULT_FAILURE_MESSAGE = 'GeoSphere-Abruf fehlgeschlagen oder Antwort ungueltig'

export interface WeatherRefreshJobParams {
  db: Kysely<DB>
  logger: Logger
  provider: WeatherProvider
  stationId: string
}

export type WeatherRefreshOutcome = 'success' | 'stale' | 'error'

export async function runWeatherRefreshJob(
  params: WeatherRefreshJobParams,
): Promise<WeatherRefreshOutcome> {
  const { db, logger, provider, stationId } = params

  let reading: Awaited<ReturnType<WeatherProvider['fetchCurrentTemperature']>>
  let failureMessage = DEFAULT_FAILURE_MESSAGE
  try {
    reading = await provider.fetchCurrentTemperature(stationId)
  } catch (err) {
    reading = null
    failureMessage = `Unerwarteter Fehler beim GeoSphere-Abruf: ${err instanceof Error ? err.message : 'unknown error'}`
  }

  if (reading) {
    await storeWeatherSuccess(db, stationId, reading.temperatureC, reading.observedAt)
    await recordSourceSuccess(db, WEATHER_SOURCE, provider.providerId)
    logger.info({ stationId, temperatureC: reading.temperatureC }, 'weather refresh completed')
    return 'success'
  }

  const status = await storeWeatherFailure(db, stationId, failureMessage)
  if (status === 'stale') {
    await recordSourceStale(db, WEATHER_SOURCE, provider.providerId, failureMessage)
  } else {
    await recordSourceError(db, WEATHER_SOURCE, provider.providerId, failureMessage)
  }
  logger.warn({ stationId, status, message: failureMessage }, 'weather refresh failed')
  return status
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'

import type { DB, WeatherStatusValue } from '../../platform/database/types.js'
import { deriveFailureStatus } from './domain/weather-status.js'
import type { WeatherFailureStatus } from './domain/weather-status.js'

/**
 * Persistence for the single-row-per-station GeoSphere weather cache
 * (`weather_cache`) — functional style matching modules/source-health/
 * source-status.ts, not a stateful class like legacy's WeatherRepository
 * (no constructor-injected PDO needed with Kysely). Port of
 * libs/Database/Repositories/WeatherRepository.php.
 */

export interface WeatherCacheRow {
  station: string
  temperatureC: number | null
  observedAt: Date | null
  fetchedAt: Date
  status: WeatherStatusValue
  message: string | null
}

function toWeatherCacheRow(row: {
  station: string
  temperature_c: number | null
  observed_at: Date | null
  fetched_at: Date
  status: WeatherStatusValue
  message: string | null
}): WeatherCacheRow {
  return {
    station: row.station,
    temperatureC: row.temperature_c,
    observedAt: row.observed_at,
    fetchedAt: row.fetched_at,
    status: row.status,
    message: row.message,
  }
}

export async function findWeather(
  db: Kysely<DB>,
  station: string,
): Promise<WeatherCacheRow | null> {
  const row = await db
    .selectFrom('weather_cache')
    .selectAll()
    .where('station', '=', station)
    .executeTakeFirst()
  return row ? toWeatherCacheRow(row) : null
}

/** Successful reading: status becomes 'ok', both value and timestamp are replaced. */
export async function storeWeatherSuccess(
  db: Kysely<DB>,
  station: string,
  temperatureC: number,
  observedAt: Date,
): Promise<void> {
  const now = new Date()
  await db
    .insertInto('weather_cache')
    .values({
      station,
      temperature_c: temperatureC,
      observed_at: observedAt,
      fetched_at: now,
      status: 'ok',
      message: null,
    })
    .onConflict((oc) =>
      oc.column('station').doUpdateSet({
        temperature_c: temperatureC,
        observed_at: observedAt,
        fetched_at: now,
        status: 'ok',
        message: null,
      }),
    )
    .execute()
}

/**
 * Failed fetch: never overwrites a previously cached valid value — only
 * `fetched_at`/`status`/`message` are touched on conflict (temperature_c/
 * observed_at are deliberately absent from the update set below, exactly
 * mirroring legacy's `storeFailure` SQL). The returned status is what was
 * actually written, so the caller (jobs/refresh-weather.ts) can report the
 * same status to source_status instead of re-deriving it separately.
 */
export async function storeWeatherFailure(
  db: Kysely<DB>,
  station: string,
  message: string,
): Promise<WeatherFailureStatus> {
  const existing = await findWeather(db, station)
  const status = deriveFailureStatus(existing !== null && existing.temperatureC !== null)
  const now = new Date()

  await db
    .insertInto('weather_cache')
    .values({
      station,
      temperature_c: null,
      observed_at: null,
      fetched_at: now,
      status,
      message,
    })
    .onConflict((oc) => oc.column('station').doUpdateSet({ fetched_at: now, status, message }))
    .execute()

  return status
}

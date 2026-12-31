// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { sql } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import pino from 'pino'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createApp } from '../../src/app/app.js'
import { runWeatherRefreshJob } from '../../src/jobs/refresh-weather.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import type { WeatherProvider, WeatherReading } from '../../src/modules/weather/provider.js'
import { loadTestConfig } from './helpers/test-config.js'
import type { Kysely } from 'kysely'

/**
 * End-to-end coverage of the GeoSphere weather module's core acceptance
 * criteria (ADR-0010): the ok/stale/
 * error state machine (WeatherServiceTest.php's scenarios, see
 * docs/adr/0010-weather-context-shape.md) and the real GET /v1/context
 * `weather` field. Runs against a real Postgres; only the WeatherProvider
 * is stubbed (mirrors legacy's own StubGeoSphereClient in
 * WeatherServiceTest.php — a clean seam, no HTTP-level mocking needed
 * here since GeoSphereClientTest.php's parsing is already covered by
 * providers/geosphere/geosphere-client.test.ts).
 */

class StubWeatherProvider implements WeatherProvider {
  readonly providerId = 'geosphere'
  constructor(private readonly reading: WeatherReading | null) {}
  async fetchCurrentTemperature(): Promise<WeatherReading | null> {
    return this.reading
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const migrationFolder = path.join(
  __dirname,
  '..',
  '..',
  'src',
  'platform',
  'database',
  'migrations',
)
const logger = pino({ level: 'silent' })

const config = loadTestConfig()
const STATION_ID = config.GEOSPHERE_STATION_ID
let db: Kysely<DB>

async function truncateDynamicTables(): Promise<void> {
  await sql`TRUNCATE TABLE weather_cache, source_status RESTART IDENTITY CASCADE`.execute(db)
}

function refresh(reading: WeatherReading | null) {
  return runWeatherRefreshJob({
    db,
    logger,
    provider: new StubWeatherProvider(reading),
    stationId: STATION_ID,
  })
}

beforeAll(async () => {
  db = createDb(config, { max: 3 })
  const migrator = new Migrator({
    db,
    provider: new FileMigrationProvider({ fs, path, migrationFolder }),
  })
  const { error } = await migrator.migrateToLatest()
  if (error) {
    throw error
  }
})

afterAll(async () => {
  await closeDb(db)
})

beforeEach(async () => {
  await truncateDynamicTables()
})

describe('GeoSphere weather refresh — ok/stale/error state machine', () => {
  it('a valid reading results in status ok, temperature stored, source_status ok', async () => {
    const outcome = await refresh({ temperatureC: 31.4, observedAt: new Date() })

    expect(outcome).toBe('success')

    const row = await db
      .selectFrom('weather_cache')
      .selectAll()
      .where('station', '=', STATION_ID)
      .executeTakeFirstOrThrow()
    expect(row.status).toBe('ok')
    expect(row.temperature_c).toBe(31.4)

    const status = await db
      .selectFrom('source_status')
      .selectAll()
      .where('source', '=', 'weather')
      .executeTakeFirstOrThrow()
    expect(status.status).toBe('ok')
  })

  it('the first-ever fetch failing results in status error, no fabricated value', async () => {
    const outcome = await refresh(null)

    expect(outcome).toBe('error')

    const row = await db
      .selectFrom('weather_cache')
      .selectAll()
      .where('station', '=', STATION_ID)
      .executeTakeFirstOrThrow()
    expect(row.status).toBe('error')
    expect(row.temperature_c).toBeNull()

    const status = await db
      .selectFrom('source_status')
      .selectAll()
      .where('source', '=', 'weather')
      .executeTakeFirstOrThrow()
    expect(status.status).toBe('error')
  })

  it('a later failure after a valid reading degrades to stale, keeps the last valid temperature', async () => {
    await refresh({ temperatureC: 22.5, observedAt: new Date(1_700_000_000_000) })
    const outcome = await refresh(null)

    expect(outcome).toBe('stale')

    const row = await db
      .selectFrom('weather_cache')
      .selectAll()
      .where('station', '=', STATION_ID)
      .executeTakeFirstOrThrow()
    expect(row.status).toBe('stale')
    expect(row.temperature_c).toBe(22.5)

    const status = await db
      .selectFrom('source_status')
      .selectAll()
      .where('source', '=', 'weather')
      .executeTakeFirstOrThrow()
    expect(status.status).toBe('stale')
  })

  it('a reading appearing again after a failure returns to status ok', async () => {
    await refresh({ temperatureC: 20.0, observedAt: new Date() })
    await refresh(null)
    const outcome = await refresh({ temperatureC: 21.0, observedAt: new Date() })

    expect(outcome).toBe('success')
    const row = await db
      .selectFrom('weather_cache')
      .selectAll()
      .where('station', '=', STATION_ID)
      .executeTakeFirstOrThrow()
    expect(row.status).toBe('ok')
    expect(row.temperature_c).toBe(21.0)
  })
})

describe('GeoSphere weather — GET /v1/context', () => {
  it('reports weather:null before any successful refresh has ever run', async () => {
    const app = createApp({
      db,
      logger,
      weather: { stationId: STATION_ID, hotThresholdCelsius: 30.0 },
    })

    const res = await app.request('/v1/context')
    const body = (await res.json()) as { data: { weather: unknown } }
    expect(body.data.weather).toBeNull()
  })

  it('reports weather:null when only a failed refresh has ever run (no fabricated value)', async () => {
    await refresh(null)

    const app = createApp({
      db,
      logger,
      weather: { stationId: STATION_ID, hotThresholdCelsius: 30.0 },
    })

    const res = await app.request('/v1/context')
    const body = (await res.json()) as { data: { weather: unknown } }
    expect(body.data.weather).toBeNull()
  })

  it('exposes the cached reading with is_hot derived from the configured threshold', async () => {
    await refresh({ temperatureC: 31.4, observedAt: new Date('2026-08-17T12:00:00.000Z') })

    const app = createApp({
      db,
      logger,
      weather: { stationId: STATION_ID, hotThresholdCelsius: 30.0 },
    })

    const res = await app.request('/v1/context')
    const body = (await res.json()) as {
      data: {
        weather: {
          station: string
          temperature_c: number
          observed_at: string
          is_hot: boolean
          status: string
        } | null
      }
    }

    expect(body.data.weather).toMatchObject({
      station: STATION_ID,
      temperature_c: 31.4,
      observed_at: '2026-08-17T12:00:00.000Z',
      is_hot: true,
      status: 'ok',
    })
  })

  it('is_hot is false when the temperature is below the configured threshold', async () => {
    await refresh({ temperatureC: 25.0, observedAt: new Date() })

    const app = createApp({
      db,
      logger,
      weather: { stationId: STATION_ID, hotThresholdCelsius: 30.0 },
    })

    const res = await app.request('/v1/context')
    const body = (await res.json()) as { data: { weather: { is_hot: boolean } | null } }
    expect(body.data.weather?.is_hot).toBe(false)
  })

  it('includes "weather" in the sources array once a refresh has run', async () => {
    await refresh({ temperatureC: 20.0, observedAt: new Date() })

    const app = createApp({
      db,
      logger,
      weather: { stationId: STATION_ID, hotThresholdCelsius: 30.0 },
    })

    const res = await app.request('/v1/context')
    const body = (await res.json()) as {
      data: { sources: Array<{ source: string; status: string }> }
    }
    const weatherSource = body.data.sources.find((s) => s.source === 'weather')
    expect(weatherSource).toMatchObject({ status: 'ok' })
  })
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'

import { findMonitorStationWithPlatforms, stationInRegion } from '../monitor/monitor-repository.js'
import type { DB } from '../../platform/database/types.js'

export interface JourneyStation {
  id: number
  name: string
  municipality: string
  /** WL-DIVA, über die das Routing der Wiener Linien die Haltestelle kennt. */
  diva: number
  lat: number
  lon: number
}

/**
 * Haltestelle für Start oder Ziel einer Verbindungssuche: dieselbe Auflösung
 * wie `GET /v1/stations/{id}` (alte IDs, ausgeblendete und gelöschte
 * Haltestellen), dazu die DIVA für die Anfrage an die Quelle.
 */
export async function findJourneyStation(
  db: Kysely<DB>,
  requestedId: number,
): Promise<JourneyStation | null> {
  const station = await findMonitorStationWithPlatforms(db, requestedId)
  if (!station) return null
  const row = await db
    // region-guard: liest eine schon über findMonitorStationWithPlatforms geprüfte Haltestelle nach
    .selectFrom('monitor_stations')
    .select(['diva', 'lat', 'lon'])
    .where('id', '=', station.id)
    .executeTakeFirst()
  if (!row) return null
  return {
    id: station.id,
    name: station.name,
    municipality: station.municipality,
    diva: row.diva,
    lat: row.lat,
    lon: row.lon,
  }
}

/**
 * Unsere Haltestellen zu den DIVAs, die in einer Verbindung vorkommen.
 * Gelöschte und ausgeblendete Haltestellen fehlen; der Halt bleibt dann ohne
 * `station_id`.
 */
export async function findStationIdsByDiva(
  db: Kysely<DB>,
  divas: number[],
): Promise<Map<number, number>> {
  const unique = [...new Set(divas)]
  if (unique.length === 0) return new Map()
  const rows = await db
    .selectFrom('monitor_stations')
    .select(['id', 'diva'])
    .where('diva', 'in', unique)
    .where('deleted', '=', false)
    .where('manually_hidden', '=', false)
    .where(stationInRegion())
    .execute()
  return new Map(rows.map((row) => [row.diva, row.id]))
}

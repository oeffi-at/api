// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'

import type { DB } from '../../platform/database/types.js'
import { recordSourceError, recordSourceSuccess } from '../source-health/source-status.js'
import type { JourneyPlanResult, JourneyPlanner, JourneyQuery } from './domain/journey.js'
import type { PlaceFinder, PlaceSearchResult } from './domain/place.js'

/** Quellenstatus der Verbindungssuche (ADR-0056, T5) in `source_status`. */
export const ROUTING_SOURCE = 'routing_wiener_linien'

const UNAVAILABLE_MESSAGE =
  'Die Routing-Schnittstelle der Wiener Linien war bei der letzten Suche nicht erreichbar.'

/**
 * Hält nach jeder echten Anfrage an die Quelle fest, ob sie antwortete, wie
 * beim Abfahrtsmonitor (`monitor_realtime`). Eine unbekannte Haltestelle ist
 * eine Antwort, kein Ausfall. Das Mitschreiben darf eine Suche nie scheitern
 * lassen.
 */
export function withRoutingSourceStatus<T extends JourneyPlanner & PlaceFinder>(
  db: Kysely<DB>,
  client: T,
): JourneyPlanner & PlaceFinder {
  const record = async (available: boolean) => {
    try {
      if (available) await recordSourceSuccess(db, ROUTING_SOURCE, 'wiener-linien')
      else await recordSourceError(db, ROUTING_SOURCE, 'wiener-linien', UNAVAILABLE_MESSAGE)
    } catch (error) {
      console.error('Recording routing availability failed:', error)
    }
  }
  return {
    async plan(query: JourneyQuery): Promise<JourneyPlanResult> {
      const result = await client.plan(query)
      await record(result.ok || result.reason !== 'unavailable')
      return result
    },
    async findPlaces(text: string): Promise<PlaceSearchResult> {
      const result = await client.findPlaces(text)
      await record(result.ok)
      return result
    },
  }
}

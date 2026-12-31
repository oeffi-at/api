// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'

import type { DB } from '../../types.js'
import { stationInRegion } from '../../../../modules/monitor/monitor-repository.js'

/**
 * Read-only lookups that let an editor pick a notice's target by name
 * instead of typing an internal id (scope ids are
 * line names, monitor station ids and disruption public_ids).
 */

const MAX_RESULTS = 20

export interface ScopeCandidate {
  id: string
  label: string
}

/** Canonical spelling of an existing, non-retired line — or `null`. */
export async function findLineName(db: Kysely<DB>, name: string): Promise<string | null> {
  const row = await db
    .selectFrom('lines')
    .select('name')
    .where((eb) => eb(eb.fn('lower', ['name']), '=', name.trim().toLowerCase()))
    .where('deleted', '=', false)
    .orderBy('id')
    .executeTakeFirst()
  return row?.name ?? null
}

export async function searchMonitorStations(
  db: Kysely<DB>,
  term: string,
): Promise<ScopeCandidate[]> {
  const rows = await db
    .selectFrom('monitor_stations')
    .select(['id', 'name', 'municipality'])
    .where('name', 'ilike', `%${term.trim()}%`)
    .where('deleted', '=', false)
    .where('manually_hidden', '=', false)
    .where(stationInRegion())
    .orderBy('name')
    .limit(MAX_RESULTS)
    .execute()
  return rows.map((row) => ({
    id: String(row.id),
    label: `${row.name} (${row.municipality}) – ID ${row.id}`,
  }))
}

/** Active disruptions whose public id or title contains `term`. */
export async function searchActiveDisruptions(
  db: Kysely<DB>,
  term: string,
): Promise<ScopeCandidate[]> {
  const pattern = `%${term.trim()}%`
  const rows = await db
    .selectFrom('disruptions')
    .select(['public_id', 'title'])
    .where('status', '=', 'active')
    .where((eb) => eb.or([eb('public_id', 'ilike', pattern), eb('title', 'ilike', pattern)]))
    .orderBy('start_time', 'desc')
    .limit(MAX_RESULTS)
    .execute()
  return rows.map((row) => ({ id: row.public_id, label: `${row.title} – ${row.public_id}` }))
}

/** Human-readable name for a stored scope id, for display only. */
export async function describeScopeTarget(
  db: Kysely<DB>,
  scopeType: string,
  scopeId: string | null,
): Promise<string | null> {
  if (scopeId === null) return null
  if (scopeType === 'station' && /^\d+$/.test(scopeId)) {
    const row = await db
      // region-guard: Name einer gespeicherten ID, nur zur Anzeige im CLI
      .selectFrom('monitor_stations')
      .select('name')
      .where('id', '=', Number(scopeId))
      .executeTakeFirst()
    return row?.name ?? null
  }
  if (scopeType === 'disruption') {
    const row = await db
      .selectFrom('disruptions')
      .select('title')
      .where('public_id', '=', scopeId)
      .executeTakeFirst()
    return row?.title ?? null
  }
  return null
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'

import type { DB, ImportRunStatus } from '../../platform/database/types.js'

/**
 * ImportRun bookkeeping (docs/ARCHITECTURE.md §6). Called by every import
 * job the same way — never duplicated per provider — so the retention
 * cleanup (pruneOldImportRuns) lives on the exact same tested code path as
 * every real import run, unlike legacy's MetricsRepository.purgeOlderThan()
 * which exists but is never actually invoked (the specific failure mode this module is designed not to repeat).
 */

export interface ImportRunCounters {
  recordsRead: number
  recordsCreated: number
  recordsChanged: number
  recordsUnchanged: number
  recordsSkipped: number
  validationErrors: number
  technicalErrors: number
}

export function emptyCounters(): ImportRunCounters {
  return {
    recordsRead: 0,
    recordsCreated: 0,
    recordsChanged: 0,
    recordsUnchanged: 0,
    recordsSkipped: 0,
    validationErrors: 0,
    technicalErrors: 0,
  }
}

export async function startImportRun(
  db: Kysely<DB>,
  params: { providerId: string; source: string; triggeredBy?: string },
): Promise<number> {
  const row = await db
    .insertInto('import_runs')
    .values({
      provider_id: params.providerId,
      source: params.source,
      started_at: new Date(),
      status: 'running',
      triggered_by: params.triggeredBy ?? 'cli',
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

export async function finishImportRun(
  db: Kysely<DB>,
  importRunId: number,
  status: Exclude<ImportRunStatus, 'running'>,
  counters: ImportRunCounters,
  message?: string | null,
): Promise<void> {
  await db
    .updateTable('import_runs')
    .set({
      finished_at: new Date(),
      status,
      records_read: counters.recordsRead,
      records_created: counters.recordsCreated,
      records_changed: counters.recordsChanged,
      records_unchanged: counters.recordsUnchanged,
      records_skipped: counters.recordsSkipped,
      validation_errors: counters.validationErrors,
      technical_errors: counters.technicalErrors,
      message: message ?? null,
    })
    .where('id', '=', importRunId)
    .execute()
}

/**
 * Deletes ImportRun rows older than `retentionDays` — invoked at the end
 * of every job run (see jobs/*), not as a separate, easily-forgotten
 * cleanup task.
 *
 * @returns number of deleted rows
 */
export async function pruneOldImportRuns(db: Kysely<DB>, retentionDays: number): Promise<number> {
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000)
  const result = await db
    .deleteFrom('import_runs')
    .where('started_at', '<', cutoff)
    .executeTakeFirst()
  return Number(result.numDeletedRows ?? 0n)
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely, Transaction } from 'kysely'

import type { DB } from '../../platform/database/types.js'

/**
 * ADR-0052: retention of `disruption_versions.raw`. The feed object is kept
 * for RAW_RETENTION_DAYS after the version was written, then cleared; the
 * version itself (title, text, times) stays.
 */
export const RAW_RETENTION_DAYS = 365

export interface RawVersionsUsage {
  /** Versions that still carry a feed object. */
  withRaw: number
  /** Of those, older than the cutoff. */
  prunable: number
  /** Storage of all stored feed objects (pg_column_size, after compression). */
  totalBytes: number
  /** Storage that pruning would free. */
  prunableBytes: number
}

export async function rawVersionsUsage(
  db: Kysely<DB> | Transaction<DB>,
  cutoff: Date,
): Promise<RawVersionsUsage> {
  const row = await db
    .selectFrom('disruption_versions')
    .select([
      sql<string>`count(*)`.as('with_raw'),
      sql<string>`count(*) filter (where valid_from < ${cutoff})`.as('prunable'),
      sql<string>`coalesce(sum(pg_column_size(raw)), 0)`.as('total_bytes'),
      sql<string>`coalesce(sum(pg_column_size(raw)) filter (where valid_from < ${cutoff}), 0)`.as(
        'prunable_bytes',
      ),
    ])
    .where('raw', 'is not', null)
    .executeTakeFirstOrThrow()
  return {
    withRaw: Number(row.with_raw),
    prunable: Number(row.prunable),
    totalBytes: Number(row.total_bytes),
    prunableBytes: Number(row.prunable_bytes),
  }
}

/** Clears `raw` of every version written before `cutoff`; returns how many. */
export async function pruneRawVersions(
  db: Kysely<DB> | Transaction<DB>,
  cutoff: Date,
): Promise<number> {
  const result = await db
    .updateTable('disruption_versions')
    .set({ raw: null })
    .where('raw', 'is not', null)
    .where('valid_from', '<', cutoff)
    .executeTakeFirst()
  return Number(result.numUpdatedRows)
}

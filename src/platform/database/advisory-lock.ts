// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * Postgres advisory lock — replaces legacy's per-job flock() file lock as the guard against two overlapping runs
 * of the same import job (e.g. a slow run still going when the next cron
 * tick fires). A DB-level lock needs no shared
 * filesystem and disappears with its connection.
 *
 * @param lockKey a stable, distinct integer per lockable job (see
 *        jobs/wiener-linien-lock-keys.ts) — advisory locks are scoped to
 *        the whole database, not a specific table/row.
 * @returns the callback's result, or the literal string 'locked' if
 *          another run already holds this lock (never blocks/waits).
 */
export async function withAdvisoryLock<DB, T>(
  db: Kysely<DB>,
  lockKey: number,
  fn: () => Promise<T>,
): Promise<T | 'locked'> {
  const result = await sql<{
    locked: boolean
  }>`select pg_try_advisory_lock(${lockKey}) as locked`.execute(db)
  const locked = result.rows[0]?.locked ?? false
  if (!locked) {
    return 'locked'
  }

  try {
    return await fn()
  } finally {
    await sql`select pg_advisory_unlock(${lockKey})`.execute(db)
  }
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'

import type { DB } from '../../platform/database/types.js'

/**
 * Per-source status tracking, consumed by GET /v1/context. Near-1:1 port
 * of legacy's SourceStatusRepository (ARCHITECTURE.md §2.1 "nahezu 1:1-Portierung"):
 *
 *  - recordSourceSuccess: a fully successful, validated import — updates
 *    last_success_at.
 *  - recordSourceStale: fetch/validation was not fully successful (e.g. a
 *    suspicious or incomplete feed), but existing data is still served —
 *    last_success_at is left untouched.
 *  - recordSourceError: a hard failure, no usable data for this run.
 */

async function upsertSourceStatus(
  db: Kysely<DB>,
  source: string,
  status: 'ok' | 'stale' | 'error',
  providerId: string,
  message: string | null,
  success: boolean,
): Promise<void> {
  const now = new Date()

  // Split into two explicit branches rather than a ternary inside the
  // values()/doUpdateSet() object literals — keeps each call's inferred
  // insert/update object shape unambiguous for Kysely's generics.
  if (success) {
    await db
      .insertInto('source_status')
      .values({
        source,
        status,
        provider_id: providerId,
        message,
        last_attempt_at: now,
        last_success_at: now,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.column('source').doUpdateSet({
          status,
          provider_id: providerId,
          message,
          last_attempt_at: now,
          updated_at: now,
          last_success_at: now,
        }),
      )
      .execute()
    return
  }

  await db
    .insertInto('source_status')
    .values({
      source,
      status,
      provider_id: providerId,
      message,
      last_attempt_at: now,
      last_success_at: null,
      updated_at: now,
    })
    .onConflict((oc) =>
      oc.column('source').doUpdateSet({
        status,
        provider_id: providerId,
        message,
        last_attempt_at: now,
        updated_at: now,
      }),
    )
    .execute()
}

export async function recordSourceSuccess(
  db: Kysely<DB>,
  source: string,
  providerId: string,
  message: string | null = null,
): Promise<void> {
  await upsertSourceStatus(db, source, 'ok', providerId, message, true)
}

export async function recordSourceStale(
  db: Kysely<DB>,
  source: string,
  providerId: string,
  message: string,
): Promise<void> {
  await upsertSourceStatus(db, source, 'stale', providerId, message, false)
}

export async function recordSourceError(
  db: Kysely<DB>,
  source: string,
  providerId: string,
  message: string,
): Promise<void> {
  await upsertSourceStatus(db, source, 'error', providerId, message, false)
}

export interface SourceStatusView {
  source: string
  status: 'ok' | 'stale' | 'error'
  lastSuccessAt: Date | null
  lastAttemptAt: Date | null
  message: string | null
}

export async function listSourceStatuses(db: Kysely<DB>): Promise<SourceStatusView[]> {
  const rows = await db.selectFrom('source_status').selectAll().execute()
  return rows.map((row) => ({
    source: row.source,
    status: row.status,
    lastSuccessAt: row.last_success_at ? new Date(row.last_success_at) : null,
    lastAttemptAt: row.last_attempt_at ? new Date(row.last_attempt_at) : null,
    message: row.message,
  }))
}

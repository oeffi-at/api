// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createHmac, randomBytes } from 'node:crypto'
import type { Kysely } from 'kysely'

import type { DB } from '../../platform/database/types.js'

/**
 * Write-side logic for POST /v1/disruptions/{id}/confirmations (ADR-0012).
 * Purely a display counter (`disruptions.confirmation_count`) — never fed
 * back into `status`/`kind`/visibility.
 */

/** "A few hours" (ADR-0012) — one confirmation per client per disruption within this window. */
export const DEDUP_WINDOW_MS = 6 * 60 * 60 * 1000

/**
 * Zufälliger Schlüssel je Prozess, nur im Speicher. Ohne ihn ließe sich aus
 * dem gespeicherten Hash durch Ausprobieren die Adresse ermitteln. Nach einem
 * Neustart werden frühere Bestätigungen deshalb nicht mehr erkannt.
 */
const CLIENT_HASH_KEY = randomBytes(32)

/** Never persists the raw IP — only this keyed hash. */
export function hashClientIp(ip: string): string {
  return createHmac('sha256', CLIENT_HASH_KEY).update(ip).digest('hex')
}

/** Deletes every row past its dedup window (indexed column, no separate job needed). */
async function pruneStaleConfirmations(db: Kysely<DB>, dedupCutoff: Date): Promise<void> {
  await db.deleteFrom('disruption_confirmations').where('confirmed_at', '<', dedupCutoff).execute()
}

export interface ConfirmationResult {
  alreadyConfirmed: boolean
  confirmationCount: number
}

/**
 * Records a confirmation for `disruptionId` from `clientIp`, unless the same
 * client already confirmed the same disruption within `DEDUP_WINDOW_MS`.
 * Returns null if the disruption doesn't exist.
 */
export async function recordConfirmation(
  db: Kysely<DB>,
  disruptionId: number,
  clientIp: string,
): Promise<ConfirmationResult | null> {
  const clientHash = hashClientIp(clientIp)
  const dedupCutoff = new Date(Date.now() - DEDUP_WINDOW_MS)
  await pruneStaleConfirmations(db, dedupCutoff)

  return db.transaction().execute(async (trx) => {
    // Checked explicitly rather than relying on the FK constraint on the
    // insert below to fail: a constraint violation would otherwise abort
    // the whole transaction with a Postgres error instead of the clean
    // "disruption doesn't exist" null this function documents.
    const exists = await trx
      .selectFrom('disruptions')
      .select('id')
      .where('id', '=', disruptionId)
      .executeTakeFirst()
    if (!exists) {
      return null
    }

    // A stale row for this exact (disruption, client) pair is deleted first
    // so the same client can confirm again once the dedup window has
    // passed — the primary key alone can't express "conflict, but only if
    // recent".
    await trx
      .deleteFrom('disruption_confirmations')
      .where('disruption_id', '=', disruptionId)
      .where('client_hash', '=', clientHash)
      .where('confirmed_at', '<', dedupCutoff)
      .execute()

    const insertResult = await trx
      .insertInto('disruption_confirmations')
      .values({ disruption_id: disruptionId, client_hash: clientHash })
      .onConflict((oc) => oc.columns(['disruption_id', 'client_hash']).doNothing())
      .executeTakeFirst()

    const alreadyConfirmed = (insertResult.numInsertedOrUpdatedRows ?? 0n) === 0n

    if (alreadyConfirmed) {
      const row = await trx
        .selectFrom('disruptions')
        .select('confirmation_count')
        .where('id', '=', disruptionId)
        .executeTakeFirst()
      return row ? { alreadyConfirmed: true, confirmationCount: row.confirmation_count } : null
    }

    const row = await trx
      .updateTable('disruptions')
      .set((eb) => ({ confirmation_count: eb('confirmation_count', '+', 1) }))
      .where('id', '=', disruptionId)
      .returning('confirmation_count')
      .executeTakeFirst()

    return row ? { alreadyConfirmed: false, confirmationCount: row.confirmation_count } : null
  })
}

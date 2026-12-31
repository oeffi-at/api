// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely } from 'kysely'

import type { DB } from '../database/types.js'

/**
 * Der prozessübergreifende Cooldown für Betriebs-Mails (ADR-0022).
 *
 * "Darf ich senden?" und "ich habe gesendet" sind **eine** Anweisung — ein
 * `INSERT … ON CONFLICT DO UPDATE … WHERE … RETURNING`. Damit können zwei
 * gleichzeitig laufende Prozesse (etwa ein manuell gestarteter Import
 * neben dem Cronjob) nicht beide dieselbe Mail verschicken, und es gibt
 * kein Zeitfenster zwischen Prüfen und Vermerken.
 */

/** Alle Schlüssel, für die aktuell eine Meldung offensteht — Grundlage der Entwarnung. */
export async function listOpenAlertKeys(db: Kysely<DB>): Promise<Set<string>> {
  const rows = await db.selectFrom('notification_state').select('key').execute()
  return new Set(rows.map((row) => row.key))
}

/**
 * `true`, wenn diese Meldung jetzt verschickt werden darf (und der Versand
 * damit zugleich vermerkt ist). `false`, wenn dieselbe Meldung erst
 * kürzlich rausging.
 *
 * Eine inhaltlich geänderte Meldung (andere `signature`) kommt sofort
 * durch: aus "Feed nicht ladbar" wird "Deletion Guard blockiert" ist eine
 * neue Information, keine Wiederholung.
 */
export async function claimNotification(
  db: Kysely<DB>,
  params: { key: string; signature: string; minIntervalMs: number; now?: Date },
): Promise<boolean> {
  const now = params.now ?? new Date()
  const cutoff = new Date(now.getTime() - params.minIntervalMs)

  const result = await sql<{ key: string }>`
    INSERT INTO notification_state (key, last_sent_at, last_signature)
    VALUES (${params.key}, ${now}, ${params.signature})
    ON CONFLICT (key) DO UPDATE
      SET last_sent_at = EXCLUDED.last_sent_at,
          last_signature = EXCLUDED.last_signature
      WHERE notification_state.last_signature <> EXCLUDED.last_signature
         OR notification_state.last_sent_at < ${cutoff}
    RETURNING key
  `.execute(db)

  return result.rows.length > 0
}

/**
 * Beendet eine offene Meldung und sagt, ob sie überhaupt offen war —
 * damit geht die Entwarnung genau einmal raus und nicht bei jedem
 * folgenden erfolgreichen Lauf erneut.
 */
export async function releaseNotification(db: Kysely<DB>, key: string): Promise<boolean> {
  const result = await db
    .deleteFrom('notification_state')
    .where('key', '=', key)
    .returning('key')
    .execute()

  return result.length > 0
}

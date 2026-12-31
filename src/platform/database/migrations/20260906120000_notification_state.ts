import { sql } from 'kysely'
import type { Kysely } from 'kysely'

/**
 * Betriebs-Benachrichtigungen (ADR-0022): merkt sich, worüber zuletzt
 * informiert wurde.
 *
 * Warum in Postgres und nicht im (optionalen) Redis: die Alarmierung darf
 * nicht von der optionalen Komponente abhängen — fällt Redis aus, wäre das
 * genau ein Zustand, über den man informiert werden möchte. Und warum
 * überhaupt persistent: die Meldungen entstehen ganz überwiegend in
 * **Cronjob-Prozessen**, die nach jedem Lauf enden. Ein Cooldown im
 * Prozessspeicher überlebt das nicht, und ohne Cooldown mailte eine seit
 * Tagen defekte Quelle alle fünf Minuten.
 *
 * Eine Zeile je Meldungsschlüssel (z. B. `source:wl_traffic`), keine
 * Historie — dieselbe Haltung wie bei `source_status` und `weather_cache`.
 * `last_signature` erlaubt es, eine *inhaltlich veränderte* Meldung sofort
 * durchzulassen, statt sie hinter dem Cooldown der vorherigen zu
 * verstecken.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE notification_state (
      key text PRIMARY KEY,
      last_sent_at timestamptz NOT NULL,
      last_signature text NOT NULL
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS notification_state`.execute(db)
}

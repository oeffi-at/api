// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import path from 'node:path'

import { ROUTING_SOURCE } from '../modules/journeys/routing-source-status.js'
import { MONITOR_REALTIME_SOURCE } from '../modules/monitor/domain/realtime-status.js'
import { listSourceStatuses } from '../modules/source-health/source-status.js'
import { loadConfig } from '../platform/config/env.js'
import { closeDb, createDb } from '../platform/database/db.js'
import { createLogger } from '../platform/logging/logger.js'
import { isCooldownExpired, recordCooldown } from '../platform/notifications/file-cooldown.js'
import { createMailTransport } from '../platform/notifications/mail-transport.js'
import { loadMailConfig } from '../platform/notifications/mail-config.js'
import { createNotifier } from '../platform/notifications/notifier.js'
import { MVO_STATIONS_SOURCE } from './run-mvo-stations-import.js'

/**
 * Am Ende eines Cron-Laufs: Quellenzustand ansehen und melden, was
 * meldenswert ist (ADR-0022).
 *
 * Bewusst **hier** und nicht in den vier Orchestratoren
 * (`run-wiener-linien-import.ts` & Co.): die sollen laut ADR-0002 reine
 * Orchestrierung bleiben, und ein Blick auf den Gesamtzustand nach allen
 * Teiljobs gibt eine Mail pro Lauf statt vier. Der Zustand, den es dafür
 * braucht, steht ohnehin schon in `source_status` — es ist also kein neuer
 * Datenpfad nötig, nur ein Blick auf den vorhandenen.
 *
 * Ohne gesetztes `NOTIFY_TRANSPORT` passiert nichts, ohne Datenbank-
 * verbindung und ohne jede Verzögerung.
 */
export async function reportImportHealth(): Promise<void> {
  const mailConfig = loadMailConfig()
  if (!mailConfig) {
    return
  }

  const config = loadConfig()
  const logger = createLogger(config)
  const db = createDb(config, { max: 1 })

  try {
    let snapshots
    try {
      snapshots = await listSourceStatuses(db)
      // While OEBB_ENABLED is off, import-oebb.ts never runs and never
      // updates this row again — whatever it was pinned at (possibly
      // "stale"/"error" from the last run before the switch was flipped)
      // would otherwise keep tripping evaluateSourceAlerts' grace-period
      // check forever, alerting on a source that is down on purpose.
      if (!config.OEBB_ENABLED) {
        snapshots = snapshots.filter((s) => s.source !== 'oebb')
      }
      // Same for the MVO station import while it is off or has no account.
      if (!config.MVO_STATIONS_ENABLED || !config.MVO_USERNAME || !config.MVO_PASSWORD) {
        snapshots = snapshots.filter((s) => s.source !== MVO_STATIONS_SOURCE)
      }
      // Monitor availability is sampled passively by user-triggered requests,
      // not by an import job. A single failed request (especially before the
      // first success) must therefore not become a persistent import alert.
      // The public context endpoint applies its own short freshness window to
      // this source; exclude it from the cron-oriented notification pipeline.
      // Same for the journey search (ADR-0056): fed only by searches, one
      // failed search must not become an import alert.
      snapshots = snapshots.filter(
        (s) => s.source !== MONITOR_REALTIME_SOURCE && s.source !== ROUTING_SOURCE,
      )
    } catch (err: unknown) {
      // Die Datenbank ist genau der Ort, an dem sonst der Cooldown steht —
      // deshalb übernimmt ihn hier eine Datei.
      logger.error({ err }, 'could not read source health, database unreachable')
      const marker = path.join(config.NOTIFY_STATE_DIR, 'notify-database-unreachable')
      if (await isCooldownExpired(marker, mailConfig.NOTIFY_MIN_INTERVAL_MINUTES * 60_000)) {
        try {
          await createMailTransport(mailConfig).send({
            subject: '[öffi.at] Datenbank nicht erreichbar',
            text: [
              'Ein Importlauf konnte den Quellenzustand nicht lesen — die Datenbank',
              'ist aus Sicht des Cronjobs nicht erreichbar.',
              '',
              `Fehler: ${err instanceof Error ? err.message : String(err)}`,
            ].join('\n'),
          })
          // Erst jetzt vermerken: ein vor dem Versand geschriebener Vermerk
          // wuerde die Meldung fuer das volle Intervall unterdruecken,
          // obwohl nie etwas ankam — und Datenbank und Mailversand koennen
          // durchaus gleichzeitig klemmen.
          await recordCooldown(marker)
        } catch (sendErr: unknown) {
          logger.error({ err: sendErr }, 'sending database-unreachable notification failed')
        }
      }
      return
    }

    const notifier = createNotifier({ db, logger, config: mailConfig })
    await notifier.reportSourceHealth(snapshots)
  } finally {
    await closeDb(db)
  }
}

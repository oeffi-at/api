// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely } from 'kysely'
import type { Logger } from 'pino'

import { listSourceStatuses } from '../modules/source-health/source-status.js'
import type { DB } from '../platform/database/types.js'
import { SOURCE_ALERT_POLICIES } from '../platform/notifications/alert-rules.js'
import type { Notifier } from '../platform/notifications/notifier.js'

/**
 * Meldet, wenn die Datenbank aus Sicht des laufenden API-Prozesses weg ist
 * — und wenn sie wieder da ist (ADR-0022).
 *
 * Ein Endpunkt meldet sich nicht von selbst, wenn ihn niemand abfragt.
 * Diese Uhr schließt genau diese Lücke, ohne einen externen Dienst
 * vorauszusetzen.
 *
 * Gemeldet werden nur **Zustandswechsel**, nicht jeder Tick. Das ist hier
 * nicht nur sparsam, sondern notwendig: der Cooldown aus
 * `notification_state` liegt in genau der Datenbank, deren Ausfall
 * gemeldet werden soll. `notifier.report()` würde deshalb zuerst
 * `claimNotification()` gegen die fehlende Datenbank versuchen, scheitern
 * und nie zum Versand kommen — die wichtigere der beiden Meldungen käme
 * also nie an, während die Entwarnung später sehr wohl ankäme (die
 * Datenbank ist dann ja wieder da). Deshalb geht die Ausfallmeldung über
 * `reportWithoutCooldown()`; die Entprellung übernimmt der
 * Zustandswechsel selbst, den sich dieser langlebige Prozess merkt.
 *
 * Zweite Aufgabe im selben Takt (ADR-0022, Nachtrag 2026-09-27): sehen, ob
 * die Import-Cronjobs überhaupt noch laufen. `reportImportHealth()` läuft in
 * den Cronjobs selbst und schweigt deshalb genau dann, wenn sie gar
 * nicht mehr gestartet werden. Dieser Prozess läuft ohnehin und liest dafür nur
 * `source_status` (platform/notifications/scheduler-freshness.ts) — er
 * startet keine Importe. Diese Meldung geht über den normalen Cooldown in
 * `notification_state`; sie wird nur bei erreichbarer Datenbank versucht.
 */
const DB_CHECK_TIMEOUT_MS = 2_000

export interface HealthWatchdogDeps {
  db: Kysely<DB>
  logger: Logger
  notifier: Notifier
  intervalMs: number
  /** Quellen, die absichtlich nicht importiert werden (z. B. `oebb` bei OEBB_ENABLED=false). */
  excludedSources?: readonly string[]
}

async function isDatabaseReachable(db: Kysely<DB>): Promise<boolean> {
  try {
    await Promise.race([
      sql`select 1`.execute(db),
      new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error('health check timed out')), DB_CHECK_TIMEOUT_MS)
      }),
    ])
    return true
  } catch {
    return false
  }
}

/** Gibt eine Funktion zum Anhalten zurück (siehe app/server.ts's shutdown). */
export function startHealthWatchdog(deps: HealthWatchdogDeps): () => void {
  if (!deps.notifier.enabled || deps.intervalMs <= 0) {
    return () => {}
  }

  let lastKnownUp = true
  const excluded = new Set(deps.excludedSources ?? [])
  // Soll-Liste und Bootstrap-Referenz: ein Cronjob, der nie gelaufen ist,
  // hat keine source_status-Zeile und fiele sonst nie auf. Referenz ist der
  // Start dieses Prozesses (Grenze: ein Neustart beginnt die Frist neu).
  const expectation = {
    expectedSources: Object.keys(SOURCE_ALERT_POLICIES).filter((s) => !excluded.has(s)),
    monitoringSince: new Date(),
  }

  async function checkSchedulerFreshness(): Promise<void> {
    try {
      const snapshots = (await listSourceStatuses(deps.db)).filter((s) => !excluded.has(s.source))
      await deps.notifier.reportSchedulerHealth(snapshots, new Date(), expectation)
    } catch (err: unknown) {
      deps.logger.error({ err }, 'checking import scheduler freshness failed')
    }
  }

  const timer = setInterval(() => {
    void (async () => {
      const up = await isDatabaseReachable(deps.db)
      if (up) {
        await checkSchedulerFreshness()
      }
      if (up === lastKnownUp) {
        return
      }
      lastKnownUp = up

      if (up) {
        deps.logger.info('database reachable again')
        await deps.notifier.reportWithoutCooldown({
          subject: '[öffi.at] Datenbank wieder erreichbar',
          body: 'Der API-Prozess erreicht die Datenbank wieder. GET /v1/health antwortet erneut mit 200.',
        })
        return
      }

      deps.logger.error('database unreachable')
      await deps.notifier.reportWithoutCooldown({
        subject: '[öffi.at] Datenbank nicht erreichbar',
        body: [
          'Der API-Prozess erreicht die Datenbank nicht mehr.',
          'GET /v1/health antwortet mit 503, ausgeliefert werden nur noch',
          'Antworten aus dem Cache (sofern konfiguriert).',
        ].join('\n'),
      })
    })()
  }, deps.intervalMs)

  // Der Prozess soll nicht allein wegen dieser Uhr am Leben bleiben.
  timer.unref()

  return () => clearInterval(timer)
}

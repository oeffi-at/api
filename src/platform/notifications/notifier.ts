// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'
import type { Logger } from 'pino'

import {
  claimNotification,
  listOpenAlertKeys,
  releaseNotification,
} from './notification-state-repository.js'
import { createMailTransport } from './mail-transport.js'
import { evaluateSourceAlerts } from './alert-rules.js'
import { evaluateSchedulerFreshness } from './scheduler-freshness.js'
import type { AlertDecision, SourceSnapshot } from './alert-rules.js'
import type { MailConfig } from './mail-config.js'
import type { SchedulerFreshnessOptions } from './scheduler-freshness.js'
import type { MailTransport } from './mail-transport.js'
import type { DB } from '../database/types.js'

/** Soll-Zustand für den Scheduler-Check — siehe scheduler-freshness.ts. */
export type SchedulerExpectation = Pick<
  SchedulerFreshnessOptions,
  'expectedSources' | 'monitoringSince'
>

/**
 * Verschickt Betriebs-Benachrichtigungen (ADR-0022).
 *
 * Zwei Zusagen, die für jede Methode hier gelten:
 *
 *  1. **Sie wirft nie.** Ein nicht erreichbarer SMTP-Server darf keinen
 *     Importlauf zu einem Fehlschlag machen und keine API-Anfrage kippen —
 *     dieselbe Haltung wie bei `pruneQuietly` in
 *     jobs/run-wiener-linien-import.ts.
 *  2. **Sie wiederholt sich nicht.** Jede Meldung geht durch den
 *     prozessübergreifenden Cooldown in `notification_state`, sonst
 *     mailte eine seit Tagen defekte Quelle alle fünf Minuten.
 */
export interface Notifier {
  readonly enabled: boolean
  /** Wertet den Quellenzustand aus und meldet, was meldenswert ist. */
  reportSourceHealth(snapshots: readonly SourceSnapshot[], now?: Date): Promise<void>
  /**
   * Meldet einen Cronjob, der keine Importversuche mehr abschließt
   * (scheduler-freshness.ts) — aufgerufen vom API-Prozess
   * (app/health-watchdog.ts), nicht aus den Cronjobs selbst.
   */
  reportSchedulerHealth(
    snapshots: readonly SourceSnapshot[],
    now?: Date,
    expectation?: SchedulerExpectation,
  ): Promise<void>
  /** Einzelmeldung mit Cooldown über `notification_state` (unerwarteter Serverfehler). */
  report(incident: { key: string; subject: string; body: string; signature: string }): Promise<void>
  /**
   * Meldung **ohne** Datenbankzugriff — für Aufrufer, die selbst
   * entprellen und deren Anlass gerade die nicht erreichbare Datenbank ist
   * (app/health-watchdog.ts). `report()` wäre dort wirkungslos: es würde
   * zuerst `claimNotification()` gegen genau die Datenbank versuchen, die
   * fehlt, scheitern und nie zum Versand kommen.
   *
   * Der Aufrufer verantwortet damit die Wiederholungsvermeidung selbst.
   * Liefert `false`, wenn der Versand scheiterte (oder der Notifier aus
   * ist) — damit ein Aufrufer sein Entprell-Fenster nicht verbraucht.
   */
  reportWithoutCooldown(incident: { subject: string; body: string }): Promise<boolean>
}

const DISABLED_NOTIFIER: Notifier = {
  enabled: false,
  async reportSourceHealth() {},
  async reportSchedulerHealth() {},
  async report() {},
  async reportWithoutCooldown() {
    return false
  },
}

export interface NotifierDeps {
  db: Kysely<DB>
  logger: Logger
  config: MailConfig | null
  /** Nur für Tests — sonst aus `config` gebaut. */
  transport?: MailTransport
}

export function createNotifier(deps: NotifierDeps): Notifier {
  if (!deps.config) {
    return DISABLED_NOTIFIER
  }

  const config = deps.config
  const transport = deps.transport ?? createMailTransport(config)
  const minIntervalMs = config.NOTIFY_MIN_INTERVAL_MINUTES * 60_000

  /** `false` = nicht zugestellt; der Aufrufer muss den Zustandsvermerk zurücknehmen. */
  async function send(
    decision: AlertDecision | null,
    subject: string,
    body: string,
  ): Promise<boolean> {
    try {
      await transport.send({ subject, text: body })
      deps.logger.info({ subject, kind: decision?.kind }, 'notification sent')
      return true
    } catch (err: unknown) {
      deps.logger.error({ err, subject }, 'sending notification failed')
      return false
    }
  }

  /**
   * Macht den Zustandsvermerk rückgängig, den ein nicht zugestellter
   * Versand hinterlassen hat: eine Störungsmeldung wird wieder
   * meldebereit, eine Entwarnung lässt ihre offene Meldung offen (und wird
   * damit beim nächsten Lauf erneut versucht).
   */
  async function rollBack(decision: AlertDecision, isRecovery: boolean, now: Date): Promise<void> {
    try {
      if (isRecovery) {
        await claimNotification(deps.db, {
          key: decision.key,
          signature: decision.signature,
          // Sofort wieder meldebereit — der Vermerk stellt nur den offenen
          // Zustand wieder her, er beginnt keine neue Sperre.
          minIntervalMs: 0,
          now,
        })
      } else {
        await releaseNotification(deps.db, decision.key)
      }
    } catch (err: unknown) {
      deps.logger.error({ err, key: decision.key }, 'restoring notification state failed')
    }
  }

  /** Schickt Entscheidungen durch den Cooldown aus `notification_state`. */
  async function dispatch(decisions: readonly AlertDecision[], now: Date): Promise<void> {
    for (const decision of decisions) {
      // Die Entwarnung schließt die offene Meldung — und geht nur
      // raus, wenn tatsächlich eine offen war.
      const isRecovery = decision.kind === 'recovered'
      const maySend = isRecovery
        ? await releaseNotification(deps.db, decision.key)
        : await claimNotification(deps.db, {
            key: decision.key,
            signature: decision.signature,
            minIntervalMs,
            now,
          })

      if (!maySend) {
        continue
      }

      if (await send(decision, decision.subject, decision.body)) {
        continue
      }

      // Zustellung fehlgeschlagen: der Vermerk wird zurückgenommen,
      // sonst gilt eine nie angekommene Meldung als verschickt. Ohne
      // das bliebe eine Störungsmeldung für die volle Cooldown-Dauer
      // unterdrückt, und eine Entwarnung wäre für immer verloren — ihre
      // offene Meldung ist ja bereits gelöscht. Betrifft genau die
      // vorübergehenden Transportfehler, die send() abfängt.
      await rollBack(decision, isRecovery, now)
    }
  }

  return {
    enabled: true,

    async reportSourceHealth(snapshots, now = new Date()): Promise<void> {
      try {
        const openAlertKeys = await listOpenAlertKeys(deps.db)
        await dispatch(evaluateSourceAlerts(snapshots, { now, openAlertKeys }), now)
      } catch (err: unknown) {
        deps.logger.error({ err }, 'evaluating source health for notifications failed')
      }
    },

    async reportSchedulerHealth(snapshots, now = new Date(), expectation = {}): Promise<void> {
      try {
        const openAlertKeys = await listOpenAlertKeys(deps.db)
        await dispatch(
          evaluateSchedulerFreshness(snapshots, { now, openAlertKeys, ...expectation }),
          now,
        )
      } catch (err: unknown) {
        deps.logger.error({ err }, 'evaluating scheduler freshness for notifications failed')
      }
    },

    async report(incident): Promise<void> {
      try {
        const maySend = await claimNotification(deps.db, {
          key: incident.key,
          signature: incident.signature,
          minIntervalMs,
        })
        // s. o. — ein fehlgeschlagener Versand darf den Cooldown nicht
        // verbrauchen.
        if (maySend && !(await send(null, incident.subject, incident.body))) {
          await releaseNotification(deps.db, incident.key)
        }
      } catch (err: unknown) {
        deps.logger.error({ err, key: incident.key }, 'sending incident notification failed')
      }
    },

    async reportWithoutCooldown(incident): Promise<boolean> {
      return send(null, incident.subject, incident.body)
    },
  }
}

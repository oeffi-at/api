// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { formatTimestamp, SOURCE_ALERT_POLICIES } from './alert-rules.js'
import type {
  AlertDecision,
  SourceAlertPolicy,
  SourceSchedule,
  SourceSnapshot,
} from './alert-rules.js'

/**
 * Bemerkt, dass ein Import-Cronjob gar nicht mehr läuft — siehe ADR-0022,
 * Nachtrag (2026-09-27).
 *
 * `reportImportHealth()` läuft am Ende der Cron-Prozesse selbst. Startet
 * der Scheduler den Job nicht mehr, meldet deshalb auch niemand etwas, und
 * `source_status` bleibt auf dem letzten Stand stehen — oft `ok`. Diese
 * Regel läuft stattdessen im ohnehin laufenden API-Prozess
 * (app/health-watchdog.ts) und sieht nur hin: sie startet keine Importe.
 *
 * Kriterium ist `last_attempt_at` (jeder abgeschlossene Versuch, auch ein
 * gescheiterter), nicht `last_success_at` — ein liefernder, aber kaputter
 * Provider ist die Sache von alert-rules.ts. Unterschieden werden also:
 *  - Source failure: der Cron läuft, die Quelle liefert nicht (alert-rules)
 *  - Deletion Guard: der Cron läuft, der Feed sah unvollständig aus (alert-rules)
 *  - Scheduler stale: seit Längerem gar kein abgeschlossener Versuch (hier)
 *
 * Eine Meldung je Cronjob (`pnpm job:import:frequent`/`:daily`), nicht je
 * Quelle — fällt der Cronjob aus, veralten alle seine Quellen gemeinsam.
 * Nur Quellen mit Policy in SOURCE_ALERT_POLICIES werden geprüft;
 * `monitor_realtime` (von Anfragen gespeist), einmalige Migrationen und
 * unbekannte Quellen nicht.
 *
 * Ein Cronjob, der nie gelaufen ist, hinterlässt gar keine
 * `source_status`-Zeile (oder eine ohne `last_attempt_at`). Dafür bekommt
 * die Regel die erwarteten Quellen (`expectedSources`) und den Beginn der
 * Überwachung (`monitoringSince`, der Start des API-Prozesses): fehlt nach
 * `schedulerStaleAfterMs` seit diesem Zeitpunkt jeder Versuch, ist die
 * Quelle ebenfalls stale. Grenze: jeder Neustart der API beginnt diese
 * Frist neu — für Quellen, die schon einmal gelaufen sind, ändert sich
 * nichts.
 *
 * Reine Funktion — ohne Datenbank, Uhr oder Mailversand.
 */

export interface SchedulerFreshnessOptions {
  now: Date
  openAlertKeys: ReadonlySet<string>
  policies?: Readonly<Record<string, SourceAlertPolicy>>
  /**
   * Quellen, die tatsächlich importiert werden sollen (ohne z. B. `oebb`
   * bei OEBB_ENABLED=false). Default: alle Quellen mit Policy.
   */
  expectedSources?: readonly string[]
  /**
   * Ab wann die Überwachung läuft. Nur damit wird eine Quelle ohne jeden
   * abgeschlossenen Versuch nach `schedulerStaleAfterMs` als stale
   * gemeldet; ohne bleibt sie (wie bisher) unbewertet.
   */
  monitoringSince?: Date
}

function hasNeverAttempted(snapshot: SourceSnapshot): boolean {
  return snapshot.lastAttemptAt === null
}

const SCHEDULE_COMMAND: Record<SourceSchedule, string> = {
  frequent: 'pnpm job:import:frequent',
  daily: 'pnpm job:import:daily',
}

export function schedulerAlertKey(schedule: SourceSchedule): string {
  return `scheduler:${schedule}`
}

export function evaluateSchedulerFreshness(
  snapshots: readonly SourceSnapshot[],
  options: SchedulerFreshnessOptions,
): AlertDecision[] {
  const policies = options.policies ?? SOURCE_ALERT_POLICIES
  const bySchedule = new Map<
    SourceSchedule,
    { observed: SourceSnapshot[]; stale: SourceSnapshot[]; staleAfterMs: number }
  >()

  const bySource = new Map(snapshots.map((snapshot) => [snapshot.source, snapshot]))
  const expected = options.expectedSources ?? Object.keys(policies)
  const nowMs = options.now.getTime()

  for (const source of expected) {
    const policy = policies[source]
    if (!policy) {
      continue
    }
    const snapshot: SourceSnapshot | undefined =
      bySource.get(source) ??
      (options.monitoringSince
        ? { source, status: 'error', lastSuccessAt: null, lastAttemptAt: null, message: null }
        : undefined)
    if (!snapshot) {
      continue
    }
    const group = bySchedule.get(policy.schedule) ?? {
      observed: [],
      stale: [],
      staleAfterMs: policy.schedulerStaleAfterMs,
    }
    group.observed.push(snapshot)
    // Ohne je einen Versuch zählt der Beginn der Überwachung als Referenz.
    const referenceMs = snapshot.lastAttemptAt?.getTime() ?? options.monitoringSince?.getTime()
    if (referenceMs !== undefined && nowMs - referenceMs > policy.schedulerStaleAfterMs) {
      group.stale.push(snapshot)
    }
    bySchedule.set(policy.schedule, group)
  }

  const decisions: AlertDecision[] = []
  for (const [schedule, group] of bySchedule) {
    const key = schedulerAlertKey(schedule)
    const command = SCHEDULE_COMMAND[schedule]

    if (group.stale.length === 0) {
      // "Läuft wieder" nur mit echtem Beleg: innerhalb der Bootstrap-Frist
      // (etwa direkt nach einem API-Neustart) ist eine Quelle ohne jeden
      // Versuch noch nicht stale, aber auch kein Zeichen einer Erholung.
      if (options.openAlertKeys.has(key) && !group.observed.some(hasNeverAttempted)) {
        decisions.push({
          key,
          kind: 'recovered',
          source: schedule,
          subject: `[öffi.at] Cronjob ${schedule} läuft wieder`,
          body: [
            `Der Cronjob "${command}" hat wieder Importversuche abgeschlossen.`,
            '',
            ...group.observed.map(
              (s) => `${s.source}: letzter Versuch ${formatTimestamp(s.lastAttemptAt)}`,
            ),
          ].join('\n'),
          signature: 'recovered',
        })
      }
      continue
    }

    const stale = [...group.stale].sort((a, b) => a.source.localeCompare(b.source))
    const allLastOk = stale.every((s) => !hasNeverAttempted(s) && s.status === 'ok')
    const neverAttempted = stale.some(hasNeverAttempted)
    const toleranceMinutes = Math.round(group.staleAfterMs / 60_000)
    decisions.push({
      key,
      kind: 'scheduler_stale',
      source: schedule,
      subject: allLastOk
        ? `[öffi.at] Cronjob ${schedule} läuft vermutlich nicht`
        : `[öffi.at] Cronjob ${schedule}: kein abgeschlossener Importversuch`,
      body: [
        `Seit mehr als ${toleranceMinutes} Minuten hat "${command}" keinen Importversuch abgeschlossen.`,
        ...(allLastOk
          ? [
              'Der jeweils letzte Versuch war erfolgreich — der Cronjob wird vermutlich nicht mehr',
              'gestartet (Scheduler pruefen). Das ist kein Fehler der Datenquelle.',
            ]
          : [
              'Der jeweils letzte Versuch war nicht durchgehend erfolgreich — der Cronjob wird nicht',
              'mehr gestartet oder bleibt haengen (Scheduler und Laufzeit pruefen).',
            ]),
        ...(neverAttempted
          ? [
              'Mindestens eine Quelle hat seit Beginn der Ueberwachung',
              `(${formatTimestamp(options.monitoringSince ?? null)}) noch nie einen Importversuch`,
              'abgeschlossen — der Cronjob ist vermutlich nicht eingerichtet.',
            ]
          : []),
        '',
        ...stale.map((s) =>
          hasNeverAttempted(s)
            ? `${s.source}: noch nie ein abgeschlossener Importversuch`
            : `${s.source}: Status ${s.status}, letzter Versuch ${formatTimestamp(s.lastAttemptAt)}, ` +
              `letzter Erfolg ${formatTimestamp(s.lastSuccessAt)}`,
        ),
      ].join('\n'),
      // Stabil, solange dieselben Quellen betroffen sind und die
      // Unterscheidung "letzter Stand ok" gleich bleibt.
      signature: `scheduler_stale:${schedule}:${allLastOk ? 'ok' : 'failing'}:${stale.map((s) => (hasNeverAttempted(s) ? `${s.source}(never)` : s.source)).join(',')}`,
    })
  }

  return decisions
}

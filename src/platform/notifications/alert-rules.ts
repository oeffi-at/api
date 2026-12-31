// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import {
  DELETION_GUARD_MESSAGE_PREFIX,
  deletionGuardRatioPercent,
  parseDisruptionDeletionGuardMessage,
} from './deletion-guard-summary.js'

export { DELETION_GUARD_MESSAGE_PREFIX }

/**
 * Entscheidet, worüber eine Betriebs-Mail verschickt wird — als reine
 * Funktion über einen Zustands-Schnappschuss, ohne Datenbank, Uhr oder
 * Mailversand. Genau deshalb ist die eigentliche Regel (die schwer zu
 * treffende Grenze zwischen "Rauschen" und "sieh nach") vollständig
 * testbar. Siehe ADR-0022 samt Nachtrag (2026-09-27).
 *
 * Kernregel: **nicht bei jedem
 * Live-Daten-Fehler, sondern erst, wenn auch die Wiederholung scheitert.**
 *
 * Umgesetzt über das Alter des letzten Erfolgs statt über einen Zähler:
 * `source_status` hält je Quelle genau eine Zeile ohne Historie, und der
 * Wetter-Job schreibt gar keine `import_runs`-Zeilen — eine
 * laufzählerbasierte Regel wäre also für einen Teil der Quellen gar nicht
 * formulierbar. "Der letzte Erfolg liegt länger zurück als zwei
 * Importintervalle" bedeutet dasselbe und gilt für alle gleichermaßen.
 *
 * Wie eine Quelle behandelt wird, steht ausdrücklich in
 * SOURCE_ALERT_POLICIES — nicht in ihrem Namen.
 *
 * Deletion Guard: der Import schützt die Daten immer sofort; entprellt wird
 * nur die Meldung.
 *  - Tägliche Quellen (`static_data`, `monitor_static`) melden sofort. Es
 *    gibt keinen nächsten Versuch fünf Minuten später, und genau dieser
 *    Zustand blieb schon einmal wochenlang unbemerkt (`static_data` stand
 *    ab 2026-08-30 auf `stale`, sichtbar nur im `message`-Feld von
 *    GET /v1/context).
 *  - Fünf-Minuten-Quellen melden erst, wenn der Guard die normale
 *    Wartezeit überdauert. Anlass: `wl_traffic` blockierte am 2026-09-26
 *    um 22:00:02Z (00:00 Wien) einmalig 31 von 42 Meldungen, der nächste
 *    Lauf um 22:05 war wieder erfolgreich — das ergab eine Alarm- und eine
 *    Entwarnungs-Mail für einen Zustand, der sich selbst erledigt hatte.
 *
 * Eine Quelle, die noch nie erfolgreich war, meldet sofort — es gibt
 * keinen letzten Erfolg, dessen Alter man abwarten könnte.
 */

export type SourceStatusValue = 'ok' | 'stale' | 'error'

export interface SourceSnapshot {
  source: string
  status: SourceStatusValue
  lastSuccessAt: Date | null
  lastAttemptAt: Date | null
  message: string | null
}

export type AlertKind = 'deletion_guard' | 'source_failing' | 'scheduler_stale' | 'recovered'

export interface AlertDecision {
  /** Schlüssel in `notification_state` — steuert den Cooldown. */
  key: string
  kind: AlertKind
  source: string
  subject: string
  body: string
  /** Ändert sich der Inhalt, darf die Meldung den Cooldown überspringen. */
  signature: string
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS

/** Welcher Cronjob eine Quelle importiert. */
export type SourceSchedule = 'frequent' | 'daily'

export interface SourceAlertPolicy {
  schedule: SourceSchedule
  /**
   * Wie lange eine Quelle scheitern darf, bevor gemeldet wird — grob zwei
   * Importintervalle.
   */
  failureGraceMs: number
  /** Ob ein blockierter Deletion Guard sofort oder erst nach `failureGraceMs` meldet. */
  deletionGuardAlert: 'immediate' | 'after_grace'
  /**
   * Ab wann ein fehlender Importversuch (`last_attempt_at`) darauf
   * hindeutet, dass der Cronjob gar nicht mehr läuft — siehe
   * scheduler-freshness.ts.
   */
  schedulerStaleAfterMs: number
}

const FREQUENT_LIVE: SourceAlertPolicy = {
  schedule: 'frequent',
  failureGraceMs: 10 * MINUTE_MS,
  deletionGuardAlert: 'after_grace',
  // Deutlich mehr als zwei Fünf-Minuten-Intervalle ohne jeden Versuch.
  schedulerStaleAfterMs: 15 * MINUTE_MS,
}

const DAILY: SourceAlertPolicy = {
  schedule: 'daily',
  failureGraceMs: 25 * HOUR_MS,
  deletionGuardAlert: 'immediate',
  // Ein verpasster Tageslauf plus Puffer für die Laufzeit.
  schedulerStaleAfterMs: 26 * HOUR_MS,
}

/**
 * Die Fünf-Minuten-Quellen laufen über `pnpm job:import:frequent`, die
 * beiden anderen über `pnpm job:import:daily`.
 */
export const SOURCE_ALERT_POLICIES: Readonly<Record<string, SourceAlertPolicy>> = {
  wl_traffic: FREQUENT_LIVE,
  wl_news: FREQUENT_LIVE,
  oebb: FREQUENT_LIVE,
  // Hat keinen Deletion Guard; die Einstellung ist dort bedeutungslos.
  weather: FREQUENT_LIVE,
  static_data: DAILY,
  monitor_static: DAILY,
}

/**
 * Für eine hier nicht gelistete (künftige) Quelle: die vorsichtigere
 * Wartezeit, und ein blockierter Guard meldet sofort. Kein
 * Scheduler-Check — `schedulerStaleAfterMs` wird für unbekannte Quellen
 * nicht verwendet (siehe scheduler-freshness.ts).
 */
const FALLBACK_POLICY: SourceAlertPolicy = { ...DAILY }

/** Abgeleitet aus SOURCE_ALERT_POLICIES — bleibt als Überschreibungs-Schnittstelle erhalten. */
export const DEFAULT_FAILURE_GRACE_MS: Record<string, number> = Object.fromEntries(
  Object.entries(SOURCE_ALERT_POLICIES).map(([source, policy]) => [source, policy.failureGraceMs]),
)

export interface EvaluateOptions {
  now: Date
  /** Schlüssel, für die aktuell eine unquittierte Meldung offensteht (aus `notification_state`). */
  openAlertKeys: ReadonlySet<string>
  failureGraceMs?: Record<string, number>
  policies?: Readonly<Record<string, SourceAlertPolicy>>
}

function alertKey(source: string): string {
  return `source:${source}`
}

export function formatTimestamp(value: Date | null): string {
  return value ? value.toISOString() : 'nie'
}

function isDeletionGuardBlocked(snapshot: SourceSnapshot): boolean {
  return (snapshot.message ?? '').startsWith(DELETION_GUARD_MESSAGE_PREFIX)
}

function deletionGuardFigures(message: string | null): string[] {
  const summary = parseDisruptionDeletionGuardMessage(message)
  if (!summary) {
    return [`Meldung: ${message ?? '(keine)'}`]
  }
  const ratio = `Quote: ${deletionGuardRatioPercent(summary)} %`
  if (summary.expectedExpired === 0 && summary.identityRetired === 0) {
    return [
      `Vorher aktive, noch zu bestaetigende Meldungen: ${summary.guardEligible}`,
      `Davon im neuen Feed unerwartet fehlend: ${summary.unexpectedMissing}`,
      `Bereits regulaer abgelaufen: ${summary.expectedExpired}`,
      ratio,
    ]
  }
  return [
    `Vorher aktiv: ${summary.activeBefore}`,
    `Regulaer abgelaufen: ${summary.expectedExpired}`,
    ...(summary.identityRetired > 0
      ? [`Durch neue Meldungen ersetzt: ${summary.identityRetired}`]
      : []),
    `Noch zu bestaetigende Meldungen: ${summary.guardEligible}`,
    `Unerwartet fehlend: ${summary.unexpectedMissing}`,
    ratio,
  ]
}

export function evaluateSourceAlerts(
  snapshots: readonly SourceSnapshot[],
  options: EvaluateOptions,
): AlertDecision[] {
  const policies = options.policies ?? SOURCE_ALERT_POLICIES
  const decisions: AlertDecision[] = []

  for (const snapshot of snapshots) {
    const key = alertKey(snapshot.source)
    const policy = policies[snapshot.source] ?? FALLBACK_POLICY

    if (snapshot.status === 'ok') {
      // Entwarnung nur, wenn vorher tatsächlich gemeldet wurde — sonst
      // bekäme man bei jedem Lauf eine "alles in Ordnung"-Mail. Das deckt
      // auch den entprellten Deletion Guard ab: blieb er still, gibt es
      // auch keine Entwarnung.
      if (options.openAlertKeys.has(key)) {
        decisions.push({
          key,
          kind: 'recovered',
          source: snapshot.source,
          subject: `[öffi.at] ${snapshot.source} liefert wieder`,
          body: [
            `Die Quelle "${snapshot.source}" wurde wieder erfolgreich importiert.`,
            '',
            `Letzter Erfolg: ${formatTimestamp(snapshot.lastSuccessAt)}`,
          ].join('\n'),
          signature: 'recovered',
        })
      }
      continue
    }

    const graceMs = options.failureGraceMs?.[snapshot.source] ?? policy.failureGraceMs
    const failingForMs =
      snapshot.lastSuccessAt === null
        ? Number.POSITIVE_INFINITY
        : options.now.getTime() - snapshot.lastSuccessAt.getTime()
    const withinGrace = failingForMs <= graceMs

    if (isDeletionGuardBlocked(snapshot)) {
      const immediate = policy.deletionGuardAlert === 'immediate'
      if (!immediate && withinGrace) {
        // Die Daten sind bereits geschützt (der Import hat nichts
        // angewendet); gemeldet wird erst, wenn der Guard auch den
        // nächsten Lauf überdauert — der Mitternachts-Fall.
        continue
      }
      decisions.push({
        key,
        kind: 'deletion_guard',
        source: snapshot.source,
        subject: immediate
          ? `[öffi.at] Deletion Guard blockiert: ${snapshot.source}`
          : `[öffi.at] Deletion Guard blockiert wiederholt: ${snapshot.source}`,
        body: [
          immediate
            ? `Der Import von "${snapshot.source}" hat eine Massenloeschung abgelehnt und`
            : `Der Import von "${snapshot.source}" wurde mehrfach durch den Deletion Guard blockiert und hat`,
          'deshalb nichts angewendet. Die bestehenden Daten bleiben unveraendert',
          'stehen und veralten, bis die Ursache behoben ist.',
          '',
          ...deletionGuardFigures(snapshot.message),
          '',
          `Letzter Erfolg: ${formatTimestamp(snapshot.lastSuccessAt)}`,
          `Letzter Versuch: ${formatTimestamp(snapshot.lastAttemptAt)}`,
        ].join('\n'),
        // Bewusst ohne die Zahlen: sie ändern sich bei einer
        // Fünf-Minuten-Quelle mit jedem Lauf, und eine geänderte Signatur
        // umginge den Cooldown — eine Mail alle fünf Minuten. Der Wechsel
        // zu oder von `source_failing` bleibt eine neue Signatur.
        signature: 'deletion_guard',
      })
      continue
    }

    if (withinGrace) {
      // Genau der Fall "ein einzelner Aussetzer" — bewusst still.
      continue
    }

    decisions.push({
      key,
      kind: 'source_failing',
      source: snapshot.source,
      subject: `[öffi.at] Datenquelle ${snapshot.source} liefert nicht (${snapshot.status})`,
      body: [
        `Die Quelle "${snapshot.source}" steht auf "${snapshot.status}" und hat auch beim`,
        'wiederholten Abruf keine verwertbaren Daten geliefert.',
        '',
        `Meldung: ${snapshot.message ?? '(keine)'}`,
        `Letzter Erfolg: ${formatTimestamp(snapshot.lastSuccessAt)}`,
        `Letzter Versuch: ${formatTimestamp(snapshot.lastAttemptAt)}`,
      ].join('\n'),
      signature: `${snapshot.status}:${snapshot.message ?? ''}`,
    })
  }

  return decisions
}

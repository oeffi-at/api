// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

/**
 * Cooldown für genau den einen Fall, in dem der normale Cooldown nicht
 * benutzbar ist: **die Datenbank ist nicht erreichbar** (ADR-0022).
 *
 * `notification_state` liegt in eben dieser Datenbank, und der Cronjob-
 * Prozess endet nach jedem Lauf — ein Vermerk im Prozessspeicher überlebt
 * das nicht. Ohne Cooldown ginge alle fünf Minuten eine Mail raus, solange
 * die Datenbank weg ist.
 *
 * Bewusst in **zwei** Funktionen geteilt statt einem "claim", der prüft und
 * gleich vermerkt: der Vermerk darf erst nach einer *erfolgreichen*
 * Zustellung entstehen. Sonst unterdrückt ein Vermerk, der vor einem
 * fehlgeschlagenen Versand geschrieben wurde, die Meldung für das volle
 * Intervall, obwohl nie etwas ankam — und genau dann, wenn Datenbank *und*
 * Mailversand gleichzeitig klemmen, wäre das der Fall.
 *
 * Bewusst ohne Locking: konkurrieren zwei Prozesse, ist die schlimmste
 * Folge eine doppelte Mail in genau der Minute, in der die Datenbank
 * ausfällt.
 */

/** `true`, wenn seit dem letzten vermerkten Versand genug Zeit vergangen ist. */
export async function isCooldownExpired(
  filePath: string,
  minIntervalMs: number,
  now: Date = new Date(),
): Promise<boolean> {
  try {
    const raw = await readFile(filePath, 'utf8')
    const lastSentAt = new Date(raw.trim())
    if (Number.isNaN(lastSentAt.getTime())) {
      // Unlesbarer Inhalt heißt "melden", nicht "unterdrücken".
      return true
    }
    return now.getTime() - lastSentAt.getTime() >= minIntervalMs
  } catch {
    // Keine Datei (erster Fall) — ebenfalls melden.
    return true
  }
}

/** Vermerkt einen **zugestellten** Versand. Schlägt das Schreiben fehl, ist die Folge höchstens eine Mail zu viel. */
export async function recordCooldown(filePath: string, now: Date = new Date()): Promise<void> {
  try {
    await mkdir(path.dirname(filePath), { recursive: true })
    await writeFile(filePath, now.toISOString(), 'utf8')
  } catch {
    // Lässt sich der Vermerk nicht schreiben, wird beim nächsten Lauf
    // erneut gemeldet — eine Mail zu viel ist besser als eine
    // verschwiegene Störung.
  }
}

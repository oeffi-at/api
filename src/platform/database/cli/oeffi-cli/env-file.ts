// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { existsSync } from 'node:fs'
import path from 'node:path'

/**
 * Das Menü lädt die Konfiguration selbst: zuerst `../config/.env`
 * (Konfiguration außerhalb des Programmordners, damit ein Update sie nicht
 * überschreibt), dann `.env` im Arbeitsverzeichnis.
 * Schon gesetzte Variablen haben Vorrang (process.loadEnvFile überschreibt
 * nichts). Die gestarteten Wartungs-CLIs erben die Werte.
 */
export function envFileCandidates(cwd: string): string[] {
  return [path.resolve(cwd, '..', 'config', '.env'), path.resolve(cwd, '.env')]
}

/** Lädt die erste vorhandene Datei; gibt ihren Pfad zurück oder null. */
export function loadMaintenanceEnv(
  cwd: string = process.cwd(),
  exists: (file: string) => boolean = existsSync,
  load: (file: string) => void = (file) => process.loadEnvFile(file),
): string | null {
  for (const file of envFileCandidates(cwd)) {
    if (!exists(file)) continue
    load(file)
    return file
  }
  return null
}

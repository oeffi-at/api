// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { CacheClient } from './cache-client.js'

/**
 * Der Cache, den es bekommt, wer keinen hat: Tests, und jede Produktion
 * ohne gesetzte `REDIS_URL`. Jede Leseoperation meldet "nichts da", jede
 * Schreiboperation tut nichts — die Aufrufer nehmen damit durchgehend ihren
 * Postgres-Pfad und verhalten sich exakt wie vor Einführung des Caches.
 *
 * Bewusst in einer eigenen Datei: `cache-client.ts` importiert `redis`, und
 * nur weil ein Test oder eine cachefreie Produktion einen Platzhalter
 * braucht, soll dieses Paket nicht geladen werden müssen (der Import des
 * Typs oben ist reiner Typ-Import und verschwindet beim Kompilieren).
 */
export function createNoopCache(): CacheClient {
  return {
    enabled: false,
    async get() {
      return null
    },
    async set() {},
    async del() {},
    async incrementWindow() {
      return null
    },
    async readNamespace() {
      return '0'
    },
    async bumpNamespace() {},
    async close() {},
  }
}

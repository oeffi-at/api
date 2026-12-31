// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto'

import { createRateLimiter, retryAfterSeconds, type RateLimitResult } from './rate-limiter.js'
import type { CacheClient } from '../cache/cache-client.js'

/**
 * Rate-Limit über den optionalen Redis (ADR-0021), mit dem bisherigen
 * prozesslokalen Limiter als Rückfallebene.
 *
 * Warum überhaupt: `rate-limiter.ts` hält Fenster im Prozessspeicher. Das
 * war richtig, solange die API ein einziger Prozess ist — mit einem
 * geteilten Store zählen aber auch Cronjob-Prozesse und ein künftiger
 * zweiter API-Prozess auf dieselben Fenster ein, und ein Neustart setzt
 * laufende Fenster nicht mehr zurück. ADR-0012 hatte einen externen Store
 * ausdrücklich verworfen ("kein Redis o. Ä. existiert im Stack"); der
 * Nachtrag dort revidiert das, seit einer existiert.
 *
 * **Fail-open auf das lokale Limit, nie fail-closed**: antwortet Redis
 * nicht, greift der prozesslokale Limiter. Ein Cache-Ausfall darf legitime
 * Anfragen nicht abweisen — aber auch nicht jede Grenze aufheben.
 *
 * Die Client-IP wird gehasht, bevor sie zum Key wird. ADR-0012 Punkt 3
 * hält für die Datenbank fest, dass nie eine rohe IP gespeichert wird;
 * dasselbe gilt hier, auch wenn der Eintrag nur Sekunden lebt.
 */
export interface AsyncRateLimiter {
  /**
   * `allowed` = innerhalb des Limits (der Versuch ist gezählt), sonst abweisen.
   * `retryAfterSeconds` = ganze Sekunden bis zum Ende des aktuellen Fensters
   * (mindestens 1), rein aus dem Fensterbucket berechnet — kein zusätzlicher
   * Redis-Roundtrip.
   */
  check(key: string): Promise<RateLimitResult>
}

function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16)
}

export function createSharedRateLimiter(
  cache: CacheClient,
  name: string,
  windowMs: number,
  maxPerWindow: number,
): AsyncRateLimiter {
  const local = createRateLimiter(windowMs, maxPerWindow)
  const windowSeconds = Math.max(1, Math.ceil(windowMs / 1000))

  return {
    async check(key: string): Promise<RateLimitResult> {
      if (cache.enabled) {
        // Festes, an der Uhr ausgerichtetes Fenster: der Bucket steckt im
        // Key, deshalb genügt ein INCR ohne Lesen-Ändern-Schreiben (und
        // deshalb läuft der Eintrag von selbst ab).
        const now = Date.now()
        const bucket = Math.floor(now / windowMs)
        const count = await cache.incrementWindow(
          `rl:${name}:${hashKey(key)}:${bucket}`,
          windowSeconds,
        )
        if (count !== null) {
          return {
            allowed: count <= maxPerWindow,
            retryAfterSeconds: retryAfterSeconds((bucket + 1) * windowMs, now, windowMs),
          }
        }
      }
      return local.check(key)
    },
  }
}

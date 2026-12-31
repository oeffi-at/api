// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Minimal in-memory, per-key sliding-window rate limiter.
 *
 * Nachtrag 2026-09-06: hier stand, die API sei ein einzelner Node-Prozess
 * und "no Redis or similar shared store exists anywhere in this codebase".
 * Der zweite Teil stimmt nicht mehr — seit ADR-0021 gibt es einen
 * *optionalen* geteilten Store (platform/cache/). Dieses Modul bleibt
 * trotzdem: ohne gesetzte REDIS_URL ist es weiterhin die einzige
 * Umsetzung, und mit gesetzter ist es die Rückfallebene, wenn Redis nicht
 * antwortet (siehe shared-rate-limiter.ts). First user of
 * this module: POST /v1/disruptions/{id}/confirmations (ADR-0012) — the
 * API's first write endpoint, and its first endpoint that needs any abuse
 * protection at all (everything else is read-only, see app.ts's CORS
 * comment).
 *
 * Sweeps expired entries opportunistically (once the map grows past
 * `sweepThreshold`) instead of a separate interval/job — same reasoning as
 * confirmations-repository.ts's inline dedup-row cleanup (no forgotten
 * background job to maintain). Without this, a long-running process would
 * otherwise accumulate one stale entry per distinct key (IP) forever.
 */

interface Window {
  count: number
  windowStart: number
}

export interface RateLimitResult {
  /** true = innerhalb des Limits (der Versuch ist gezählt), false = abweisen. */
  allowed: boolean
  /** Ganze Sekunden bis zum Ende des aktuellen Zählfensters, mindestens 1. */
  retryAfterSeconds: number
}

export interface RateLimiter {
  /** Returns true if `key` is still within its limit (and records this attempt), false if it should be rejected. */
  allow(key: string): boolean
  /** Wie `allow`, liefert zusätzlich die Restzeit des aktuellen Fensters (für `Retry-After`). */
  check(key: string): RateLimitResult
}

/** Restzeit bis `resetAtMs` in ganzen Sekunden, auf 1..ceil(windowMs/1000) begrenzt. */
export function retryAfterSeconds(resetAtMs: number, nowMs: number, windowMs: number): number {
  const maxSeconds = Math.max(1, Math.ceil(windowMs / 1000))
  return Math.min(maxSeconds, Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)))
}

export function createRateLimiter(
  windowMs: number,
  maxPerWindow: number,
  sweepThreshold = 10_000,
): RateLimiter {
  const windows = new Map<string, Window>()

  function sweep(now: number): void {
    if (windows.size < sweepThreshold) {
      return
    }
    for (const [key, window] of windows) {
      if (now - window.windowStart >= windowMs) {
        windows.delete(key)
      }
    }
  }

  function check(key: string): RateLimitResult {
    const now = Date.now()
    sweep(now)
    const existing = windows.get(key)

    if (!existing || now - existing.windowStart >= windowMs) {
      windows.set(key, { count: 1, windowStart: now })
      return { allowed: true, retryAfterSeconds: retryAfterSeconds(now + windowMs, now, windowMs) }
    }

    const retryAfter = retryAfterSeconds(existing.windowStart + windowMs, now, windowMs)
    if (existing.count >= maxPerWindow) {
      return { allowed: false, retryAfterSeconds: retryAfter }
    }

    existing.count += 1
    return { allowed: true, retryAfterSeconds: retryAfter }
  }

  return {
    allow: (key) => check(key).allowed,
    check,
  }
}

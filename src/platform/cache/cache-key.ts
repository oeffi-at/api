// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto'

/**
 * Namensräume für die Invalidierung.
 *
 * Importe laufen als **eigene Prozesse**, teilen sich mit dem API-Prozess aber denselben
 * Redis. Ein Import muss also Keys ungültig machen können, die ein anderer
 * Prozess geschrieben hat.
 *
 * Statt Keys per Muster zu suchen (`KEYS`/`SCAN` — auf einer
 * geteilten Instanz nicht vertretbar, siehe ADR-0021) trägt jeder Key die
 * aktuelle Version seines Namensraums. Ein `INCR` auf den Versionszähler
 * macht damit alle Keys des Namensraums auf einen Schlag unerreichbar; die
 * alten laufen still über ihre TTL aus.
 *
 * `/v1/map` braucht keinen Namensraum: sein Key enthält bereits
 * `map_state.revision` und ist damit von selbst selbstinvalidierend.
 */
export const CACHE_NAMESPACES = {
  /** Störungslisten und -detailseiten (WL-Verkehr, WL-News, ÖBB). */
  disruptions: 'disruptions',
  /** Nahezu statische Stammdaten: Kategorien, Linien, Linientypen, Betreiber. */
  reference: 'reference',
  /** GET /v1/context. */
  context: 'context',
  /** Abfahrtsmonitor-Verzeichnis (Haltestellensuche). */
  monitor: 'monitor',
} as const

export type CacheNamespace = (typeof CACHE_NAMESPACES)[keyof typeof CACHE_NAMESPACES]

export function versionedKey(namespace: string, version: string, key: string): string {
  return `v${version}:${namespace}:${key}`
}

/**
 * Stable prefix for the set of providers currently hidden (OEBB_ENABLED,
 * see platform/config/env.ts) — folded into disruption cache keys so a
 * config change can never serve, or fail to invalidate, an entry cached
 * under a different setting. Sorted so key identity doesn't depend on
 * call-site array order.
 */
export function disabledProvidersKeyPart(disabledProviders: readonly string[]): string {
  return [...disabledProviders].sort().join(',')
}

/**
 * The GET /v1/disruptions/{id} cache key — shared by disruptions.route.ts
 * (writes/reads it) and confirmations.route.ts (invalidates it on a new
 * confirmation), so the two can never drift apart again. They did once: a
 * PR review caught disruptions.route.ts gaining `disabledProvidersKeyPart`
 * while confirmations.route.ts still invalidated the old bare `detail:${id}`
 * key, silently breaking "shows the new count immediately".
 */
export function disruptionDetailCacheKey(disabledProviders: readonly string[], id: string): string {
  // v8: `stop_notice.group` also names an earlier notice (ADR-0044 Nachtrag 2026-12-02); v7: `incident` (ADR-0047); v6: `related` order, `repeat_count`, `relation`, `is_stop_notice` (ADR-0040 Nachtrag 2026-11); v5: `stop_notice.group` from the parent (ADR-0044 Nachtrag); v4: `stop_notice` (ADR-0044); v3: `source_url` (ADR-0042); v2: `related` (ADR-0040).
  return `detail:v8:${disabledProvidersKeyPart(disabledProviders)}:${id}`
}

/**
 * Stabiler Schlüsselanteil für einen validierten Query-Parametersatz.
 *
 * Bewusst über das bereits **validierte** Objekt, nicht über den rohen
 * Query-String: `?status=active&kind=elevator` und
 * `?kind=elevator&status=active` sind dieselbe Anfrage und sollen sich
 * denselben Eintrag teilen, statt den Cache mit Permutationen zu füllen.
 * Undefinierte Werte fallen raus, damit ein weggelassener und ein explizit
 * leerer Parameter nicht auseinanderlaufen.
 */
export function hashQuery(query: Record<string, unknown>): string {
  const normalized = Object.entries(query)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => [key, value] as const)

  return createHash('sha1').update(JSON.stringify(normalized)).digest('hex').slice(0, 16)
}

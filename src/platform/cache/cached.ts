// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { gunzipSync, gzipSync } from 'node:zlib'

import { versionedKey } from './cache-key.js'
import type { CacheClient } from './cache-client.js'

/**
 * Die zwei Aufrufmuster, die sich jede gecachte Route teilt. Ohne sie
 * stünde in jeder Route dieselbe Treffer/Fehlschlag/Schreib-Logik.
 */
export interface CacheSpec {
  /**
   * Namensraum für die Invalidierung (cache-key.ts), oder `null`, wenn der
   * Key seine Version bereits selbst enthält (GET /v1/map: die Revision).
   */
  namespace: string | null
  key: string
  /** `0` schaltet das Caching für diese Familie ab (siehe env.ts). */
  ttlSeconds: number
  /**
   * Größere Werte werden nicht abgelegt. Schutz für eine geteilte
   * Instanz mit begrenztem Speicher (ADR-0021).
   */
  maxValueBytes: number
  /**
   * Entscheidet, ob ein *erzeugter* Wert überhaupt abgelegt wird. Ohne das
   * würde `cachedJson` auch ein `null` serialisieren und damit einen
   * Negativeintrag anlegen — eine gerade erst importierte Störung bliebe
   * dann bis zum Ablauf der TTL unsichtbar. Default: alles cachen.
   */
  shouldCache?: (value: unknown) => boolean
}

async function resolveKey(cache: CacheClient, spec: CacheSpec): Promise<string> {
  if (spec.namespace === null) {
    return spec.key
  }
  const version = await cache.readNamespace(spec.namespace)
  return versionedKey(spec.namespace, version, spec.key)
}

function isCacheable(cache: CacheClient, spec: CacheSpec): boolean {
  return cache.enabled && spec.ttlSeconds > 0
}

/**
 * Entfernt genau den Eintrag, den `cachedJson`/`cachedGzipText` unter
 * derselben Beschreibung angelegt hätten.
 *
 * Absichtlich kein Namensraum-Bump: der leert **alle** Einträge des
 * Namensraums. Für „genau dieses eine Objekt hat sich geändert" ist das
 * unverhältnismäßig — siehe die Bestätigungen in
 * api/v1/confirmations.route.ts.
 */
export async function invalidateJson(
  cache: CacheClient,
  spec: Pick<CacheSpec, 'namespace' | 'key'>,
): Promise<void> {
  if (!cache.enabled) {
    return
  }
  await cache.del(await resolveKey(cache, { ...spec, ttlSeconds: 0, maxValueBytes: 0 }))
}

/**
 * Liefert den Wert aus dem Cache oder erzeugt ihn. Bei jedem Zweifel
 * (kein Cache, Fehler, unlesbarer Eintrag) wird `produce()` aufgerufen —
 * das Verhalten ohne Redis ist damit exakt das bisherige.
 */
export async function cachedJson<T>(
  cache: CacheClient,
  spec: CacheSpec,
  produce: () => Promise<T>,
): Promise<T> {
  if (!isCacheable(cache, spec)) {
    return produce()
  }

  const key = await resolveKey(cache, spec)
  const hit = await cache.get(key)
  if (hit !== null) {
    try {
      return JSON.parse(hit) as T
    } catch {
      // Beschädigter/veralteter Eintrag: neu erzeugen statt zu scheitern.
      // Kein delete() nötig, der Überschreiber unten erledigt das.
    }
  }

  const value = await produce()
  if (spec.shouldCache && !spec.shouldCache(value)) {
    return value
  }

  const text = JSON.stringify(value)
  if (Buffer.byteLength(text) <= spec.maxValueBytes) {
    await cache.set(key, text, spec.ttlSeconds)
  }
  return value
}

/**
 * Wie `cachedJson`, gibt aber den **serialisierten** JSON-Text zurück und
 * legt ihn gzip-komprimiert (base64-kodiert) ab.
 *
 * Für GET /v1/map: die Antwort ist ~8,4 MB und entsteht aus PostGIS-
 * Simplify über ~370 Geometrien plus ein `JSON.parse` je Feature. Den Text
 * direkt zurückzugeben spart bei einem Treffer nicht nur die Datenbank,
 * sondern auch das erneute Serialisieren; die Kompression senkt den
 * Speicherbedarf in einer geteilten Instanz um etwa das
 * Achtfache (ADR-0021). Base64 statt roher Bytes, weil der Cache bewusst
 * eine reine String-Schnittstelle hat — der Aufschlag von einem Drittel
 * fällt gegenüber dem Kompressionsgewinn nicht ins Gewicht.
 */
export async function cachedGzipText<T>(
  cache: CacheClient,
  spec: CacheSpec,
  produce: () => Promise<T>,
): Promise<string> {
  if (!isCacheable(cache, spec)) {
    return JSON.stringify(await produce())
  }

  const key = await resolveKey(cache, spec)
  const hit = await cache.get(key)
  if (hit !== null) {
    try {
      return gunzipSync(Buffer.from(hit, 'base64')).toString('utf8')
    } catch {
      // s. o. — neu erzeugen statt scheitern.
    }
  }

  const text = JSON.stringify(await produce())
  const packed = gzipSync(Buffer.from(text, 'utf8')).toString('base64')
  if (Buffer.byteLength(packed) <= spec.maxValueBytes) {
    await cache.set(key, packed, spec.ttlSeconds)
  }
  return text
}

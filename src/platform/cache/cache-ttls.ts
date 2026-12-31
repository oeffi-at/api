// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { CacheClient } from './cache-client.js'

/**
 * TTLs je Endpunkt-Familie, in Sekunden. Gefüllt aus den `CACHE_TTL_*`-
 * Umgebungsvariablen (platform/config/env.ts); `0` schaltet die jeweilige
 * Familie ab.
 *
 * Absichtlich kurz gehalten. Invalidiert wird zwar aktiv (die Importjobs
 * erhöhen die Namensraum-Version, siehe cache-key.ts), aber Importe
 * und API-Prozess können getrennt konfiguriert sein. Ist `REDIS_URL` nur bei
 * einem von beiden gesetzt, invalidiert niemand — dann ist die TTL die einzige Obergrenze
 * für die Veraltung, und deshalb muss sie für sich allein vertretbar sein.
 */
export interface CacheTtls {
  contextSeconds: number
  disruptionsSeconds: number
  referenceSeconds: number
  mapSeconds: number
  monitorDeparturesSeconds: number
  /** Obergrenze für einen einzelnen Eintrag; GET /v1/map hat seine eigene. */
  maxValueBytes: number
  maxMapValueBytes: number
}

/** Dieselben Werte wie die `CACHE_TTL_*`-Defaults in platform/config/env.ts. */
export const DEFAULT_CACHE_TTLS: CacheTtls = {
  contextSeconds: 10,
  disruptionsSeconds: 30,
  referenceSeconds: 300,
  mapSeconds: 86_400,
  monitorDeparturesSeconds: 15,
  maxValueBytes: 2 * 1024 * 1024,
  maxMapValueBytes: 8 * 1024 * 1024,
}

/** Was eine Route zum Cachen braucht — als ein Parameter statt zwei. */
export interface RouteCache {
  client: CacheClient
  ttls: CacheTtls
}

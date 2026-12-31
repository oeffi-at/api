// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Logger } from 'pino'

import type { Config } from '../config/env.js'

export type WarmUpConfig = Pick<Config, 'REDIS_URL' | 'CACHE_WARMUP_URL'>

/** Seiten, die die Startseite lädt (Frontend: status=active, per_page=100). */
const DISRUPTIONS_PAGE_SIZE = 100
/** Schutz gegen eine inkonsistente `total_pages`-Angabe. */
const MAX_PAGES = 10
const REQUEST_TIMEOUT_MS = 5_000

/**
 * Wärmt den Cache nach einem Import auf.
 *
 * Jeder erfolgreiche Import erhöht die Namensraum-Version (job-cache.ts) und
 * leert damit den Cache der Störungsliste vollständig. Ohne Aufwärmen zahlt
 * der nächste Besucher die volle Abfrage. Hier ruft der Job deshalb dieselben
 * Anfragen ab wie die Startseite — als echter HTTP-Aufruf der API, damit
 * Cache-Key und Producer garantiert identisch sind, statt sie nachzubauen.
 *
 * Bewusst einfaches `fetch` und nicht `safe-http-client`: das Ziel ist die
 * vom Betreiber konfigurierte, eigene API (oft Loopback), keine externe
 * Quelle, gegen die der SSRF-Schutz gedacht ist.
 *
 * No-op ohne `CACHE_WARMUP_URL` oder `REDIS_URL` (Redis bleibt optional).
 * Wirft nie: ein Fehler hier darf einen erfolgreichen Importlauf nicht kippen.
 */
export async function warmDisruptionCache(
  config: WarmUpConfig,
  logger: Logger,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  if (!config.REDIS_URL || !config.CACHE_WARMUP_URL) {
    return
  }
  const base = config.CACHE_WARMUP_URL.replace(/\/+$/, '')

  async function get(path: string): Promise<unknown> {
    const res = await fetchFn(`${base}${path}`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      // Die konfigurierte URL darf nicht auf einen anderen Dienst umleiten.
      redirect: 'error',
    })
    if (!res.ok) {
      throw new Error(`warm-up ${path} responded ${res.status}`)
    }
    return res.json()
  }

  try {
    let page = 1
    let totalPages = 1
    while (page <= Math.min(totalPages, MAX_PAGES)) {
      const body = (await get(
        `/v1/disruptions?status=active&page=${page}&per_page=${DISRUPTIONS_PAGE_SIZE}`,
      )) as { meta?: { pagination?: { total_pages?: number } } }
      totalPages = body.meta?.pagination?.total_pages ?? 1
      page += 1
    }
    await get('/v1/context')
  } catch (err: unknown) {
    logger.warn({ err }, 'cache warm-up skipped')
  }
}

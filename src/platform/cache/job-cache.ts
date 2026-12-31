// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { closeCache, createCacheClient } from './cache-client.js'
import type { Config } from '../config/env.js'
import type { Logger } from 'pino'

/** Nur die Cache-Felder — Importjobs brauchen nichts vom Rest der Config. */
export type CacheConfig = Pick<
  Config,
  'REDIS_URL' | 'REDIS_DATABASE' | 'REDIS_KEY_PREFIX' | 'CACHE_COMMAND_TIMEOUT_MS'
>

/** Kurz gehalten: ein Cronjob soll an einem toten Redis keine Zeit verlieren. */
const JOB_CONNECT_TIMEOUT_MS = 1_000

/**
 * Erhöht die Versionen der genannten Namensräume (cache-key.ts) — der
 * Weg, auf dem ein **Cronjob-Prozess** den Cache des davon getrennten
 * API-Prozesses ungültig macht.
 *
 * Ohne gesetzte `REDIS_URL` passiert nichts, ohne jede Verbindung und ohne
 * jede Verzögerung.
 *
 * Wirft nie: ein Cache-Problem darf einen erfolgreichen Importlauf nicht
 * nachträglich zu einem gemeldeten Fehler machen — dieselbe Haltung wie
 * `pruneQuietly`/`pruneMediaQuietly` in jobs/run-wiener-linien-import.ts.
 * Im schlimmsten Fall bleibt der Cache bis zum Ablauf seiner (kurzen) TTL
 * stehen.
 */
export async function bumpCacheNamespaces(
  config: CacheConfig,
  logger: Logger,
  namespaces: readonly string[],
): Promise<void> {
  if (!config.REDIS_URL || namespaces.length === 0) {
    return
  }

  let cache
  try {
    cache = await createCacheClient(
      {
        redisUrl: config.REDIS_URL,
        database: config.REDIS_DATABASE,
        keyPrefix: config.REDIS_KEY_PREFIX,
        commandTimeoutMs: config.CACHE_COMMAND_TIMEOUT_MS,
        connectTimeoutMs: JOB_CONNECT_TIMEOUT_MS,
      },
      logger,
    )
    for (const namespace of namespaces) {
      await cache.bumpNamespace(namespace)
    }
  } catch (err: unknown) {
    logger.warn({ err, namespaces }, 'cache invalidation skipped')
  } finally {
    if (cache) {
      await closeCache(cache)
    }
  }
}

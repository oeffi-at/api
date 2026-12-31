// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createClient } from 'redis'
import type { Logger } from 'pino'

import { parseRedisUrl } from './redis-url.js'

/**
 * Optionaler, geteilter Cache auf Redis-Basis.
 *
 * Redis ist bewusst keine Voraussetzung (docs/PROJECT_GUIDE.md §4,
 * ADR-0021). Diese Umsetzung nimmt das
 * wörtlich — ohne gesetzte `REDIS_URL` liefert `createCacheClient()` einen
 * No-Op-Client, und jeder Aufrufer verhält sich exakt wie vor dieser
 * Änderung. Siehe docs/adr/0021-optionaler-redis-cache.md.
 *
 * Zweite, ebenso wichtige Eigenschaft: **kein Cache-Fehler darf je eine
 * Anfrage oder einen Importlauf kippen.** Jede Operation fängt hier ihre
 * eigenen Fehler ab und liefert `null`/`void`; der Aufrufer nimmt dann
 * seinen normalen Postgres-Pfad. Deshalb auch:
 *
 *  - `disableOfflineQueue: true` — Kommandos warten nicht auf eine
 *    Verbindung, sondern scheitern sofort. Ohne das würde ein toter Redis
 *    jede Anfrage bis ins Timeout hängen lassen statt sie zu bedienen.
 *  - ein `error`-Listener auf dem Client — node-redis wirft sonst
 *    unbehandelt.
 *  - ein hartes Zeitlimit je Kommando (`commandTimeoutMs`), damit auch ein
 *    erreichbarer, aber überlasteter Redis die API nicht ausbremst.
 *  - gedrosseltes Fehler-Logging: die erste Meldung sofort, danach höchstens
 *    eine pro Minute — ein Redis-Ausfall soll das Log nicht fluten.
 */
export interface CacheClient {
  /** false = No-Op-Client (REDIS_URL nicht gesetzt). Für Logs/Tests. */
  readonly enabled: boolean
  get(key: string): Promise<string | null>
  set(key: string, value: string, ttlSeconds: number): Promise<void>
  /**
   * Entfernt genau einen Eintrag. Gegenstück zum Namensraum-Bump für die
   * Fälle, in denen sich nachweislich **ein** Objekt geändert hat und ein
   * Bump (der den ganzen Namensraum leert) unverhältnismäßig wäre.
   */
  del(key: string): Promise<void>
  /**
   * `INCR` + `EXPIRE … NX` für ein Rate-Limit-Fenster. `null` heißt
   * ausdrücklich "Redis konnte nicht antworten" — der Aufrufer muss dann
   * auf seinen prozesslokalen Zähler zurückfallen, nicht etwa durchlassen.
   */
  incrementWindow(key: string, windowSeconds: number): Promise<number | null>
  /** Aktuelle Version eines Namensraums (siehe cache-key.ts). */
  readNamespace(namespace: string): Promise<string>
  /** Erhöht die Version eines Namensraums — invalidiert alle seine Keys auf einen Schlag. */
  bumpNamespace(namespace: string): Promise<void>
  close(): Promise<void>
}

export interface CacheClientOptions {
  redisUrl?: string
  database?: number
  keyPrefix: string
  commandTimeoutMs: number
  /**
   * Wie lange auf die erste Verbindung gewartet wird. Default:
   * `commandTimeoutMs * 20`. Kurzlebige Cron-Prozesse setzen das kleiner —
   * sie sollen an einem nicht erreichbaren Redis keine Sekunden ihres
   * Cron-Budgets verlieren (siehe ADR-0019 zur Laufzeitrechnung).
   */
  connectTimeoutMs?: number
}

const ERROR_LOG_INTERVAL_MS = 60_000
const MAX_RECONNECT_DELAY_MS = 10_000
/** Boot darf an einem nicht erreichbaren Redis nicht hängen bleiben. */
const CONNECT_TIMEOUT_FACTOR = 20

class NoopCacheClient implements CacheClient {
  readonly enabled = false
  async get(): Promise<string | null> {
    return null
  }
  async set(): Promise<void> {}
  async del(): Promise<void> {}
  async incrementWindow(): Promise<number | null> {
    return null
  }
  async readNamespace(): Promise<string> {
    return '0'
  }
  async bumpNamespace(): Promise<void> {}
  async close(): Promise<void> {}
}

/**
 * Nur die fünf Kommandos, die dieses Modul überhaupt benutzt — statt der
 * vollen, stark generischen `RedisClientType` von node-redis. Hält die
 * Klasse unabhängig von deren Typparametern und macht sie im Unit-Test
 * ohne laufenden Redis fakebar.
 */
export interface RedisCommands {
  get(key: string): Promise<string | null>
  set(key: string, value: string, options: { EX: number }): Promise<unknown>
  del(key: string): Promise<number>
  incr(key: string): Promise<number>
  expire(key: string, seconds: number, mode: 'NX'): Promise<unknown>
  close(): Promise<void>
}

export class RedisCacheClient implements CacheClient {
  readonly enabled = true
  private lastErrorLoggedAt = 0

  constructor(
    private readonly client: RedisCommands,
    private readonly logger: Logger,
    private readonly keyPrefix: string,
    private readonly commandTimeoutMs: number,
  ) {}

  private prefixed(key: string): string {
    return `${this.keyPrefix}${key}`
  }

  /**
   * Einziger Ort, an dem ein Redis-Fehler entstehen darf. `fallback` ist
   * immer das, was der Aufrufer bei "kein Cache verfügbar" erwartet.
   */
  private async guard<T>(operation: string, run: () => Promise<T>, fallback: T): Promise<T> {
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`redis command timed out after ${this.commandTimeoutMs}ms`)),
            this.commandTimeoutMs,
          )
        }),
      ])
    } catch (err) {
      this.logProblem(operation, err)
      return fallback
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private logProblem(operation: string, err: unknown): void {
    const now = Date.now()
    if (now - this.lastErrorLoggedAt < ERROR_LOG_INTERVAL_MS) {
      return
    }
    this.lastErrorLoggedAt = now
    this.logger.warn({ err, operation }, 'cache unavailable, serving without it')
  }

  async get(key: string): Promise<string | null> {
    return this.guard('get', async () => this.client.get(this.prefixed(key)), null)
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    await this.guard(
      'set',
      async () => {
        await this.client.set(this.prefixed(key), value, { EX: ttlSeconds })
      },
      undefined,
    )
  }

  async del(key: string): Promise<void> {
    await this.guard(
      'del',
      async () => {
        await this.client.del(this.prefixed(key))
      },
      undefined,
    )
  }

  async incrementWindow(key: string, windowSeconds: number): Promise<number | null> {
    return this.guard(
      'incrementWindow',
      async () => {
        const prefixed = this.prefixed(key)
        const count = await this.client.incr(prefixed)
        // NX: die Ablaufzeit wird nur beim ersten Treffer im Fenster
        // gesetzt, sonst würde jeder weitere Versuch das Fenster
        // verlängern und das Limit faktisch aufheben.
        if (count === 1) {
          await this.client.expire(prefixed, windowSeconds, 'NX')
        }
        return count
      },
      null,
    )
  }

  async readNamespace(namespace: string): Promise<string> {
    const value = await this.guard(
      'readNamespace',
      async () => this.client.get(this.prefixed(`ns:${namespace}`)),
      null,
    )
    // Kein Schreiben auf dem Lesepfad: fehlt der Zähler, ist "0" eine
    // genauso gültige Version wie jede andere.
    return value ?? '0'
  }

  async bumpNamespace(namespace: string): Promise<void> {
    await this.guard(
      'bumpNamespace',
      async () => {
        await this.client.incr(this.prefixed(`ns:${namespace}`))
      },
      undefined,
    )
  }

  async close(): Promise<void> {
    try {
      await this.client.close()
    } catch (err) {
      this.logger.warn({ err }, 'closing cache client failed')
    }
  }
}

/**
 * `redisUrl` nicht gesetzt → No-Op-Client. Ein *ungültiger* Wert wirft
 * dagegen: das ist ein Konfigurationsfehler, kein "Cache halt aus" (gleiche
 * Haltung wie loadConfig()).
 */
export async function createCacheClient(
  options: CacheClientOptions,
  logger: Logger,
): Promise<CacheClient> {
  if (!options.redisUrl || options.redisUrl.trim().length === 0) {
    return new NoopCacheClient()
  }

  const connection = parseRedisUrl(options.redisUrl, options.database)
  const client = createClient({
    ...connection,
    disableOfflineQueue: true,
    socket: {
      ...connection.socket,
      reconnectStrategy: (retries: number) =>
        Math.min(1_000 * 2 ** Math.min(retries, 10), MAX_RECONNECT_DELAY_MS),
    },
  })

  let lastConnectErrorLoggedAt = 0
  client.on('error', (err: unknown) => {
    const now = Date.now()
    if (now - lastConnectErrorLoggedAt < ERROR_LOG_INTERVAL_MS) {
      return
    }
    lastConnectErrorLoggedAt = now
    logger.warn({ err }, 'redis connection error, continuing without cache')
  })

  // node-redis' RedisClientType ist über Module/Functions/Scripts/RESP
  // generisch; strukturell erfüllt der Client RedisCommands, die Generics
  // lassen sich aber nicht ohne Weiteres aufeinander abbilden. Die
  // Einschränkung auf die tatsächlich benutzten fünf Kommandos passiert
  // deshalb hier, an genau einer Stelle.
  const commands = client as unknown as RedisCommands
  const cache = new RedisCacheClient(commands, logger, options.keyPrefix, options.commandTimeoutMs)

  // Ein nicht erreichbarer Redis darf den Start nicht blockieren — der
  // Client versucht im Hintergrund weiter, bis dahin degradiert alles.
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      client.connect(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('redis connect timed out')),
          options.connectTimeoutMs ?? options.commandTimeoutMs * CONNECT_TIMEOUT_FACTOR,
        )
      }),
    ])
    logger.info({ database: options.database ?? 0 }, 'cache connected')
  } catch (err) {
    logger.warn({ err }, 'cache not reachable at startup, continuing without it')
  } finally {
    if (timer) clearTimeout(timer)
  }

  return cache
}

export async function closeCache(cache: CacheClient): Promise<void> {
  await cache.close()
}

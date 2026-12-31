// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Übersetzt `REDIS_URL` in die Verbindungsoptionen von node-redis.
 *
 * Zwei Formen:
 *
 *  - **TCP** (`redis://host:port`)
 *  - **Unix-Socket** (`unix:/pfad/zu/redis.sock`)
 */
export interface RedisConnectionOptions {
  url?: string
  socket?: { path: string }
  database?: number
}

export function parseRedisUrl(raw: string, database?: number): RedisConnectionOptions {
  const value = raw.trim()
  if (value.length === 0) {
    throw new Error('REDIS_URL is empty')
  }

  const base = database !== undefined ? { database } : {}

  // `unix:` ist kein von WHATWG-URL zerlegbares Schema mit Host — der Rest
  // ist einfach ein Dateipfad, also hier bewusst kein `new URL()`.
  if (value.startsWith('unix:')) {
    const path = value.slice('unix:'.length)
    if (!path.startsWith('/')) {
      throw new Error(`REDIS_URL: expected an absolute socket path after "unix:", got "${path}"`)
    }
    return { ...base, socket: { path } }
  }

  // Ein blanker Pfad ohne Schema ist die zweite gängige Schreibweise für
  // einen Socket und wird ebenso akzeptiert.
  if (value.startsWith('/')) {
    return { ...base, socket: { path: value } }
  }

  if (!value.startsWith('redis://') && !value.startsWith('rediss://')) {
    throw new Error(
      `REDIS_URL: expected "redis://…", "rediss://…", "unix:/…" or an absolute socket path, got "${value}"`,
    )
  }
  return { ...base, url: value }
}

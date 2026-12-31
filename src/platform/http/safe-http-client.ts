// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { open } from 'node:fs/promises'

/**
 * SSRF-hardened HTTP client for all outbound requests (Wiener Linien feeds,
 * news media downloads). Port of libs/Http/SafeHttpClient.php's behavior
 * (see ARCHITECTURE.md §5), re-implemented
 * against Node's native fetch rather than translated line-by-line:
 *
 *  - the host allowlist is re-checked on EVERY redirect hop (redirects are
 *    followed manually, one at a time — never delegated to the runtime's
 *    automatic redirect handling, which would skip that re-check);
 *  - only http/https schemes are ever followed;
 *  - a hard byte cap aborts the download mid-stream, not just after the
 *    fact;
 *  - connect and total timeouts are tracked separately, the total one
 *    as a deadline over the whole attempt rather than per redirect hop;
 *  - this function never throws — any failure (host/scheme rejected,
 *    timeout, over the byte cap, network error, non-2xx response) yields
 *    `null`. Callers treat that uniformly as "keep the existing data, mark
 *    the source degraded" (the same contract legacy's callers rely on).
 *
 * Bounded retries (ADR-0019; the original rebuild plan's "Schutz vor fehlerhaften
 * Feeds" explicitly required "Timeouts und begrenzte Retries", which this
 * client previously had only the timeout half of): a whole fresh attempt
 * (from the original URL, not from mid-redirect-chain) is retried, with a
 * short exponential backoff, but only for failure classes a retry can
 * plausibly fix — a thrown network/timeout error or a 5xx response. A 4xx,
 * a disallowed host/scheme, an exceeded byte cap, or an exhausted/missing
 * redirect are treated as fatal and returned immediately: retrying an
 * unchanged deterministic failure just delays the caller for nothing.
 * Every one of `safeFetch`'s callers gets this for free via the default
 * below — no call site had to change. The one intentional exception is
 * `monitor-realtime-client.ts`'s live per-request departure proxy, which
 * passes `maxRetries: 0` (see its own comment) since retrying there would
 * both add user-facing latency and multiply load against Wiener Linien's
 * live API per incoming request.
 *
 * `fetchImpl` is injectable (default: the global fetch) purely for
 * synchronous, network-free unit testing — see safe-http-client.test.ts.
 */

const DEFAULT_MAX_REDIRECTS = 5
const DEFAULT_MAX_RETRIES = 2
const DEFAULT_RETRY_DELAY_MS = 500

export interface SafeFetchOptions {
  /** Exact, case-insensitive hostname allowlist — checked on every hop. */
  allowedHosts: string[]
  connectTimeoutMs: number
  totalTimeoutMs: number
  maxBytes: number
  maxRedirects?: number
  /** Additional attempts after a retryable failure (network error/timeout, 5xx). Default 2. */
  maxRetries?: number
  /** Base delay before a retry; doubles each subsequent attempt. Default 500ms. */
  retryDelayMs?: number
  /**
   * Request-Methode. Default `GET` — bis 2026-09-06 war das die einzige
   * Möglichkeit. Nur wegen des Brevo-Mailversands ergänzt
   * (platform/notifications/mail-transport.ts): ARCHITECTURE.md §5
   * verlangt, dass *aller* ausgehende HTTP-Verkehr durch diesen Client
   * geht, also wurde er um die drei fehlenden Felder erweitert, statt für
   * einen einzelnen Aufrufer daran vorbei zu gehen. Host-Allowlist,
   * Timeouts, Byte-Deckel und die Redirect-Prüfung gelten unverändert.
   *
   * Achtung beim Zusammenspiel mit `maxRetries`: ein POST ist im
   * Allgemeinen nicht idempotent. Aufrufer, für die ein doppelt
   * ausgeführter Request schädlich wäre (z. B. eine zweite Mail), müssen
   * `maxRetries: 0` setzen.
   */
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string
  /**
   * Treat `304 Not Modified` as success instead of a broken redirect. Only
   * meaningful with conditional request headers (`If-None-Match`,
   * `If-Modified-Since`); used by `safeDownloadToFile` for the large
   * timetable feeds (ADR-0055), which are re-checked daily but change a few
   * times a year.
   */
  acceptNotModified?: boolean
}

export interface SafeFetchResult {
  body: Buffer
  finalUrl: string
  status: number
}

function isAllowedHost(url: URL, allowedHosts: string[]): boolean {
  const host = url.hostname.toLowerCase()
  return allowedHosts.some((allowed) => allowed.toLowerCase() === host)
}

function isAllowedScheme(url: URL): boolean {
  return url.protocol === 'http:' || url.protocol === 'https:'
}

type BodyReader<T> = (response: Response, maxBytes: number) => Promise<T | null | 'error'>

/** `null` body read cleanly hit the byte cap (fatal, deterministic); a thrown reader error (e.g. connection dropped mid-stream) is caught here too, so it can be classified `retryable` by the caller instead of escaping this "never throws" module. */
async function readWithByteCap(
  response: Response,
  maxBytes: number,
): Promise<Buffer | null | 'error'> {
  const reader = response.body?.getReader()
  if (!reader) {
    return Buffer.alloc(0)
  }

  const chunks: Uint8Array[] = []
  let total = 0

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        return null
      }
      chunks.push(value)
    }
  } catch {
    return 'error'
  }

  return Buffer.concat(chunks)
}

/**
 * Why an attempt failed — only surfaced through `safeFetchWithOutcome`
 * (see there); `safeFetch` itself still collapses every failure to `null`.
 */
export type SafeFetchFailureReason =
  'invalid_url' | 'blocked' | 'timeout' | 'network' | 'http_status' | 'too_large' | 'redirect'

export interface SafeFetchFailure {
  reason: SafeFetchFailureReason
  /** Set for `http_status` only. */
  status?: number
}

interface AttemptSuccess<T> {
  body: T | null
  finalUrl: string
  status: number
  headers: Headers
}

type AttemptOutcome<T> =
  | { kind: 'success'; result: AttemptSuccess<T> }
  | ({ kind: 'retryable' } & SafeFetchFailure)
  | ({ kind: 'fatal' } & SafeFetchFailure)

/**
 * One full pass over `startUrl`, following redirects manually
 * (re-validating host + scheme on each hop) and enforcing separate
 * connect/total timeouts plus a hard byte cap. Never throws. Classifies
 * every failure as `retryable` (a thrown network/timeout error, or a 5xx
 * response — worth another whole attempt) or `fatal` (anything else —
 * retrying would deterministically fail again).
 */
async function attemptFetch<T>(
  startUrl: URL,
  options: SafeFetchOptions,
  fetchImpl: typeof fetch,
  readBody: BodyReader<T>,
): Promise<AttemptOutcome<T>> {
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS
  let currentUrl = startUrl

  // `totalTimeoutMs` is a budget for the whole attempt, redirect chain
  // included — established once, here, rather than restarted per hop. A
  // per-hop timer would let a chain run for up to
  // (maxRedirects + 1) x totalTimeoutMs, which with the defaults is 90s
  // where the option promises 15s, and which ADR-0019's retry budget
  // calculation assumed away.
  const deadline = Date.now() + options.totalTimeoutMs

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!isAllowedScheme(currentUrl) || !isAllowedHost(currentUrl, options.allowedHosts)) {
      return { kind: 'fatal', reason: 'blocked' }
    }

    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) {
      // Same class as an abort by the timer below: the attempt ran out of
      // time, which another attempt may well survive.
      return { kind: 'retryable', reason: 'timeout' }
    }

    const totalController = new AbortController()
    const totalTimer = setTimeout(() => totalController.abort(), remainingMs)
    // Emulates a distinct "connect" timeout: aborts if headers haven't
    // arrived yet, but is cleared once they have, leaving totalTimer to
    // cover the (potentially slow) body download. Still per hop — a slow
    // connect is a per-hop symptom — but never beyond the overall deadline.
    const connectTimer = setTimeout(
      () => totalController.abort(),
      Math.min(options.connectTimeoutMs, remainingMs),
    )

    let response: Response
    try {
      response = await fetchImpl(currentUrl, {
        method: options.method ?? 'GET',
        headers: options.headers,
        body: options.body,
        redirect: 'manual',
        signal: totalController.signal,
      })
      clearTimeout(connectTimer)
    } catch {
      clearTimeout(totalTimer)
      clearTimeout(connectTimer)
      return {
        kind: 'retryable',
        reason: totalController.signal.aborted ? 'timeout' : 'network',
      }
    }

    if (response.status === 304 && options.acceptNotModified === true) {
      clearTimeout(totalTimer)
      await response.body?.cancel().catch(() => undefined)
      return {
        kind: 'success',
        result: {
          body: null,
          finalUrl: currentUrl.toString(),
          status: 304,
          headers: response.headers,
        },
      }
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      clearTimeout(totalTimer)
      if (!location || hop === maxRedirects) {
        return { kind: 'fatal', reason: 'redirect' }
      }
      try {
        currentUrl = new URL(location, currentUrl)
      } catch {
        return { kind: 'fatal', reason: 'redirect' }
      }
      continue
    }

    if (!response.ok) {
      clearTimeout(totalTimer)
      return {
        kind: response.status >= 500 ? 'retryable' : 'fatal',
        reason: 'http_status',
        status: response.status,
      }
    }

    const body = await readBody(response, options.maxBytes)
    clearTimeout(totalTimer)
    if (body === 'error') {
      return { kind: 'retryable', reason: totalController.signal.aborted ? 'timeout' : 'network' }
    }
    if (body === null) {
      return { kind: 'fatal', reason: 'too_large' }
    }

    return {
      kind: 'success',
      result: {
        body,
        finalUrl: currentUrl.toString(),
        status: response.status,
        headers: response.headers,
      },
    }
  }

  return { kind: 'fatal', reason: 'redirect' }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export type SafeFetchOutcome =
  { ok: true; result: SafeFetchResult } | ({ ok: false } & SafeFetchFailure)

/**
 * Same request, same guarantees (host allowlist per hop, timeouts, byte
 * cap, bounded retries) as `safeFetch`, but reports *why* the last attempt
 * failed instead of collapsing it to `null`. Added for the machine-
 * translation client (ADR-0034), which must tell an input-specific 400
 * apart from a 429/5xx/timeout (provider unhealthy, stop the run) and a
 * 401/403 (configuration). Never throws; response bodies of failed
 * requests are never read or returned.
 */
export async function safeFetchWithOutcome(
  url: string,
  options: SafeFetchOptions,
  fetchImpl: typeof fetch = fetch,
): Promise<SafeFetchOutcome> {
  const outcome = await fetchWithRetries(url, options, fetchImpl, readWithByteCap)
  if (!outcome.ok) {
    return outcome
  }
  const { body, finalUrl, status } = outcome.result
  return { ok: true, result: { body: body ?? Buffer.alloc(0), finalUrl, status } }
}

type RetriedOutcome<T> =
  { ok: true; result: AttemptSuccess<T> } | ({ ok: false } & SafeFetchFailure)

async function fetchWithRetries<T>(
  url: string,
  options: SafeFetchOptions,
  fetchImpl: typeof fetch,
  readBody: BodyReader<T>,
): Promise<RetriedOutcome<T>> {
  let startUrl: URL
  try {
    startUrl = new URL(url)
  } catch {
    return { ok: false, reason: 'invalid_url' }
  }

  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS

  for (let attempt = 0; ; attempt++) {
    const outcome = await attemptFetch(startUrl, options, fetchImpl, readBody)
    if (outcome.kind === 'success') {
      return { ok: true, result: outcome.result }
    }
    if (outcome.kind === 'fatal' || attempt >= maxRetries) {
      const failure: SafeFetchFailure = { reason: outcome.reason }
      if (outcome.status !== undefined) {
        failure.status = outcome.status
      }
      return { ok: false, ...failure }
    }
    await sleep(retryDelayMs * 2 ** attempt)
  }
}

/**
 * Fetches `url` with bounded retries on transient failure — see the module
 * doc above. Never throws — returns `null` on any (retried-out or fatal)
 * failure.
 */
export async function safeFetch(
  url: string,
  options: SafeFetchOptions,
  fetchImpl: typeof fetch = fetch,
): Promise<SafeFetchResult | null> {
  const outcome = await safeFetchWithOutcome(url, options, fetchImpl)
  return outcome.ok ? outcome.result : null
}

export interface SafeDownloadConditions {
  /** `ETag` of the copy already imported; sent as `If-None-Match`. */
  etag?: string | null
  /** `Last-Modified` of the copy already imported; sent as `If-Modified-Since`. */
  lastModified?: string | null
}

export type SafeDownloadOutcome =
  | {
      ok: true
      notModified: false
      bytes: number
      finalUrl: string
      etag: string | null
      lastModified: string | null
    }
  | { ok: true; notModified: true; finalUrl: string }
  | ({ ok: false } & SafeFetchFailure)

/**
 * Streams a large response straight into `filePath` instead of buffering it
 * (ADR-0055: the timetable feeds are 100–175 MB ZIP archives). Same
 * guarantees as `safeFetch` — host allowlist on every redirect hop, connect
 * and total timeouts, hard byte cap mid-stream, bounded retries — plus an
 * optional conditional request: with a known `ETag`/`Last-Modified`, an
 * unchanged file answers `304` and nothing is written. The file is
 * truncated before every attempt; on failure its content is undefined and
 * the caller must not use it. Never throws.
 */
export async function safeDownloadToFile(
  url: string,
  filePath: string,
  options: SafeFetchOptions & { conditions?: SafeDownloadConditions },
  fetchImpl: typeof fetch = fetch,
): Promise<SafeDownloadOutcome> {
  const { conditions, ...fetchOptions } = options
  const headers: Record<string, string> = { ...(fetchOptions.headers ?? {}) }
  if (conditions?.etag) {
    headers['If-None-Match'] = conditions.etag
  }
  if (conditions?.lastModified) {
    headers['If-Modified-Since'] = conditions.lastModified
  }
  const conditional = conditions?.etag != null || conditions?.lastModified != null

  const writeToFile: BodyReader<number> = async (response, maxBytes) => {
    const reader = response.body?.getReader()
    const handle = await open(filePath, 'w')
    let total = 0
    try {
      if (!reader) {
        return 0
      }
      for (;;) {
        const { done, value } = await reader.read()
        if (done) {
          break
        }
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined)
          return null
        }
        await handle.write(value)
      }
      return total
    } catch {
      return 'error'
    } finally {
      await handle.close().catch(() => undefined)
    }
  }

  const outcome = await fetchWithRetries(
    url,
    { ...fetchOptions, method: 'GET', headers, acceptNotModified: conditional },
    fetchImpl,
    writeToFile,
  )
  if (!outcome.ok) {
    return outcome
  }
  const { result } = outcome
  if (result.status === 304) {
    return { ok: true, notModified: true, finalUrl: result.finalUrl }
  }
  return {
    ok: true,
    notModified: false,
    bytes: result.body ?? 0,
    finalUrl: result.finalUrl,
    etag: result.headers.get('etag'),
    lastModified: result.headers.get('last-modified'),
  }
}

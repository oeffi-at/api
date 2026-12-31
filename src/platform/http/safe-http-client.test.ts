// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { safeDownloadToFile, safeFetch, safeFetchWithOutcome } from './safe-http-client.js'

const BASE_OPTIONS = {
  allowedHosts: ['example.com'],
  connectTimeoutMs: 1000,
  totalTimeoutMs: 1000,
  maxBytes: 1024,
  // Real retry delays would make this suite slow without changing what's
  // being asserted (call counts/results) — 0 keeps timing out of the way.
  retryDelayMs: 0,
}

function textResponse(body: string, init: ResponseInit = { status: 200 }): Response {
  return new Response(body, init)
}

function redirectResponse(location: string): Response {
  return new Response(null, { status: 302, headers: { location } })
}

function streamResponse(chunkSizes: number[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const size of chunkSizes) {
        controller.enqueue(new Uint8Array(size))
      }
      controller.close()
    },
  })
  return new Response(stream, { status: 200 })
}

describe('safeFetch', () => {
  it('returns the body on a successful same-host fetch', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(textResponse('hello'))

    const result = await safeFetch('https://example.com/feed.json', BASE_OPTIONS, fetchImpl)

    expect(result?.body.toString('utf-8')).toBe('hello')
    expect(result?.status).toBe(200)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('rejects a disallowed host without ever calling fetch', async () => {
    const fetchImpl = vi.fn()

    const result = await safeFetch('https://evil.example/', BASE_OPTIONS, fetchImpl)

    expect(result).toBeNull()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('rejects a non-http(s) scheme without ever calling fetch', async () => {
    const fetchImpl = vi.fn()

    const result = await safeFetch('ftp://example.com/file', BASE_OPTIONS, fetchImpl)

    expect(result).toBeNull()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('returns null for an unparseable URL', async () => {
    const fetchImpl = vi.fn()

    const result = await safeFetch('not a url', BASE_OPTIONS, fetchImpl)

    expect(result).toBeNull()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('follows a redirect to another allowed host and re-validates it', async () => {
    const options = { ...BASE_OPTIONS, allowedHosts: ['example.com', 'cdn.example.com'] }
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(redirectResponse('https://cdn.example.com/asset.png'))
      .mockResolvedValueOnce(textResponse('image-bytes'))

    const result = await safeFetch('https://example.com/redirect', options, fetchImpl)

    expect(result?.body.toString('utf-8')).toBe('image-bytes')
    expect(result?.finalUrl).toBe('https://cdn.example.com/asset.png')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('rejects a redirect to a host outside the allowlist and never fetches it', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(redirectResponse('https://evil.example/steal'))

    const result = await safeFetch('https://example.com/redirect', BASE_OPTIONS, fetchImpl)

    expect(result).toBeNull()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('gives up after exceeding the maximum number of redirects', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(redirectResponse('https://example.com/next'))

    const result = await safeFetch(
      'https://example.com/start',
      { ...BASE_OPTIONS, maxRedirects: 2 },
      fetchImpl,
    )

    expect(result).toBeNull()
    // hop 0, 1, 2 all redirect; the 3rd (index === maxRedirects) is rejected
    // without a further fetch call.
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('aborts and returns null once the byte cap is exceeded mid-stream', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(streamResponse([3, 3]))

    const result = await safeFetch(
      'https://example.com/big',
      { ...BASE_OPTIONS, maxBytes: 5 },
      fetchImpl,
    )

    expect(result).toBeNull()
  })

  it('returns null for a non-2xx client error response, without retrying (not a transient failure)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(textResponse('not found', { status: 404 }))

    const result = await safeFetch('https://example.com/missing', BASE_OPTIONS, fetchImpl)

    expect(result).toBeNull()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('never throws: a network error from fetch is swallowed into null (after exhausting retries)', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('ECONNRESET'))

    await expect(safeFetch('https://example.com/', BASE_OPTIONS, fetchImpl)).resolves.toBeNull()
    // Default maxRetries is 2 — 1 initial attempt + 2 retries.
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('host matching is case-insensitive', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(textResponse('ok'))

    const result = await safeFetch('https://EXAMPLE.com/feed.json', BASE_OPTIONS, fetchImpl)

    expect(result?.body.toString('utf-8')).toBe('ok')
  })

  describe('retries', () => {
    it('retries a network error and succeeds on the second attempt', async () => {
      const fetchImpl = vi
        .fn()
        .mockRejectedValueOnce(new Error('ECONNRESET'))
        .mockResolvedValueOnce(textResponse('hello'))

      const result = await safeFetch('https://example.com/feed.json', BASE_OPTIONS, fetchImpl)

      expect(result?.body.toString('utf-8')).toBe('hello')
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    })

    it('retries a 5xx response and gives up after exhausting maxRetries', async () => {
      const fetchImpl = vi.fn().mockResolvedValue(textResponse('boom', { status: 503 }))

      const result = await safeFetch(
        'https://example.com/feed.json',
        { ...BASE_OPTIONS, maxRetries: 1 },
        fetchImpl,
      )

      expect(result).toBeNull()
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    })

    it('does not retry a 4xx response', async () => {
      const fetchImpl = vi.fn().mockResolvedValue(textResponse('nope', { status: 400 }))

      const result = await safeFetch('https://example.com/feed.json', BASE_OPTIONS, fetchImpl)

      expect(result).toBeNull()
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    })

    it('does not retry a byte-cap overflow', async () => {
      const fetchImpl = vi.fn().mockResolvedValue(streamResponse([3, 3]))

      const result = await safeFetch(
        'https://example.com/big',
        { ...BASE_OPTIONS, maxBytes: 5 },
        fetchImpl,
      )

      expect(result).toBeNull()
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    })

    it('honors maxRetries: 0 (the live-monitor-proxy case) — exactly one attempt', async () => {
      const fetchImpl = vi.fn().mockRejectedValue(new Error('ECONNRESET'))

      const result = await safeFetch(
        'https://example.com/',
        { ...BASE_OPTIONS, maxRetries: 0 },
        fetchImpl,
      )

      expect(result).toBeNull()
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    })

    it('treats a stream error mid-download as retryable rather than throwing', async () => {
      const brokenStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(2))
          controller.error(new Error('stream reset'))
        },
      })
      const fetchImpl = vi
        .fn()
        .mockResolvedValueOnce(new Response(brokenStream, { status: 200 }))
        .mockResolvedValueOnce(textResponse('recovered'))

      const result = await safeFetch('https://example.com/feed.json', BASE_OPTIONS, fetchImpl)

      expect(result?.body.toString('utf-8')).toBe('recovered')
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    })
  })

  describe('total timeout', () => {
    // Fake timers make the deadline observable without the suite actually
    // waiting; safeFetch awaits between hops, so only the *Async* variants
    // let the promise chain progress.
    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    /** Resolves after `delayMs` on the fake clock, and rejects if aborted first — like a real slow hop. */
    function slowResponse(delayMs: number, build: () => Response) {
      return (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(build()), delayMs)
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(new Error('aborted'))
          })
        })
    }

    it('spends totalTimeoutMs across the whole redirect chain, not per hop', async () => {
      // Each hop takes 400ms against a 1000ms budget, so the third hop is
      // cut off. Per-hop timers would instead grant every hop a fresh
      // 1000ms and walk the full chain — up to maxRedirects + 1 = 6 fetches
      // and ~6x the advertised timeout.
      const fetchImpl = vi.fn(slowResponse(400, () => redirectResponse('https://example.com/next')))

      const pending = safeFetch(
        'https://example.com/feed.json',
        { ...BASE_OPTIONS, totalTimeoutMs: 1000, maxRedirects: 5, maxRetries: 0 },
        fetchImpl as unknown as typeof fetch,
      )
      await vi.advanceTimersByTimeAsync(5000)

      await expect(pending).resolves.toBeNull()
      expect(fetchImpl).toHaveBeenCalledTimes(3)
    })

    it('still follows a redirect chain that finishes inside the budget', async () => {
      const fetchImpl = vi
        .fn(slowResponse(10, () => redirectResponse('https://example.com/next')))
        .mockImplementationOnce(slowResponse(10, () => redirectResponse('https://example.com/b')))
        .mockImplementationOnce(slowResponse(10, () => redirectResponse('https://example.com/c')))
        .mockImplementationOnce(slowResponse(10, () => textResponse('hello')))

      const pending = safeFetch(
        'https://example.com/feed.json',
        { ...BASE_OPTIONS, totalTimeoutMs: 1000, maxRedirects: 5, maxRetries: 0 },
        fetchImpl as unknown as typeof fetch,
      )
      await vi.advanceTimersByTimeAsync(5000)

      const result = await pending
      expect(result?.body.toString()).toBe('hello')
      expect(fetchImpl).toHaveBeenCalledTimes(3)
    })

    it('retries after the deadline cuts an attempt short', async () => {
      const fetchImpl = vi
        .fn(slowResponse(10, () => textResponse('hello')))
        .mockImplementationOnce(slowResponse(5000, () => textResponse('too late')))

      const pending = safeFetch(
        'https://example.com/feed.json',
        { ...BASE_OPTIONS, totalTimeoutMs: 1000, maxRetries: 1 },
        fetchImpl as unknown as typeof fetch,
      )
      await vi.advanceTimersByTimeAsync(10_000)

      const result = await pending
      expect(result?.body.toString()).toBe('hello')
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    })
  })
})

describe('safeFetchWithOutcome', () => {
  it('reports the HTTP status of a fatal 4xx without retrying', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(textResponse('nope', { status: 400 }))

    const outcome = await safeFetchWithOutcome(
      'https://example.com/x',
      { ...BASE_OPTIONS, maxRetries: 2 },
      fetchImpl,
    )

    expect(outcome).toEqual({ ok: false, reason: 'http_status', status: 400 })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('reports 429 and 5xx as http_status with their status', async () => {
    for (const status of [429, 503]) {
      const fetchImpl = vi.fn().mockResolvedValue(textResponse('busy', { status }))
      const outcome = await safeFetchWithOutcome(
        'https://example.com/x',
        { ...BASE_OPTIONS, maxRetries: 0 },
        fetchImpl,
      )
      expect(outcome).toEqual({ ok: false, reason: 'http_status', status })
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    }
  })

  it('distinguishes a network error from a timeout', async () => {
    const network = vi.fn().mockRejectedValue(new TypeError('fetch failed'))
    expect(
      await safeFetchWithOutcome(
        'https://example.com/x',
        { ...BASE_OPTIONS, maxRetries: 0 },
        network,
      ),
    ).toEqual({ ok: false, reason: 'network' })

    const hanging = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    )
    expect(
      await safeFetchWithOutcome(
        'https://example.com/x',
        { ...BASE_OPTIONS, connectTimeoutMs: 10, totalTimeoutMs: 10, maxRetries: 0 },
        hanging as unknown as typeof fetch,
      ),
    ).toEqual({ ok: false, reason: 'timeout' })
  })

  it('reports a disallowed host as blocked without any request', async () => {
    const fetchImpl = vi.fn()
    expect(await safeFetchWithOutcome('https://evil.example/x', BASE_OPTIONS, fetchImpl)).toEqual({
      ok: false,
      reason: 'blocked',
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('returns the result on success, exactly like safeFetch', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(textResponse('hello'))
    const outcome = await safeFetchWithOutcome('https://example.com/x', BASE_OPTIONS, fetchImpl)
    expect(outcome.ok && outcome.result.body.toString()).toBe('hello')
  })
})

describe('safeDownloadToFile', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'safe-download-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('streams the body into the file and reports ETag and Last-Modified', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response('zipdata', {
        status: 200,
        headers: { etag: '"abc"', 'last-modified': 'Mon, 07 Dec 2026 05:09:58 GMT' },
      }),
    )
    const file = path.join(dir, 'feed.zip')

    const result = await safeDownloadToFile(
      'https://example.com/gtfs.zip',
      file,
      BASE_OPTIONS,
      fetchImpl,
    )

    expect(result).toEqual({
      ok: true,
      notModified: false,
      bytes: 7,
      finalUrl: 'https://example.com/gtfs.zip',
      etag: '"abc"',
      lastModified: 'Mon, 07 Dec 2026 05:09:58 GMT',
    })
    expect(await readFile(file, 'utf-8')).toBe('zipdata')
  })

  it('sends conditional headers and treats 304 as unchanged', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 304 }))

    const result = await safeDownloadToFile(
      'https://example.com/gtfs.zip',
      path.join(dir, 'feed.zip'),
      { ...BASE_OPTIONS, conditions: { etag: '"abc"', lastModified: 'yesterday' } },
      fetchImpl,
    )

    expect(result).toEqual({
      ok: true,
      notModified: true,
      finalUrl: 'https://example.com/gtfs.zip',
    })
    const init = fetchImpl.mock.calls[0]![1] as RequestInit
    expect(init.headers).toMatchObject({
      'If-None-Match': '"abc"',
      'If-Modified-Since': 'yesterday',
    })
  })

  it('treats 304 without conditions as a broken redirect', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 304 }))

    const result = await safeDownloadToFile(
      'https://example.com/gtfs.zip',
      path.join(dir, 'feed.zip'),
      BASE_OPTIONS,
      fetchImpl,
    )

    expect(result).toEqual({ ok: false, reason: 'redirect' })
  })

  it('aborts mid-stream above the byte cap', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(streamResponse([800, 800]))

    const result = await safeDownloadToFile(
      'https://example.com/gtfs.zip',
      path.join(dir, 'feed.zip'),
      BASE_OPTIONS,
      fetchImpl,
    )

    expect(result).toEqual({ ok: false, reason: 'too_large' })
  })

  it('reports a 404 with its status, without retrying', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(textResponse('nope', { status: 404 }))

    const result = await safeDownloadToFile(
      'https://example.com/GTFS_Fahrplan_2027.zip',
      path.join(dir, 'feed.zip'),
      BASE_OPTIONS,
      fetchImpl,
    )

    expect(result).toEqual({ ok: false, reason: 'http_status', status: 404 })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})

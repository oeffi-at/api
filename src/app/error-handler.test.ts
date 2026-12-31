// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { Hono } from 'hono'
import pino from 'pino'
import { describe, expect, it, vi } from 'vitest'

import { AppError } from '../platform/errors/app-error.js'
import type { Notifier } from '../platform/notifications/notifier.js'
import { createErrorHandler } from './error-handler.js'

/**
 * Deliberately decoupled from /v1/health (see health.route.ts) — the
 * generic {error:{...}} envelope is exercised here via a dedicated
 * throw-on-purpose route, not by overloading the health endpoint's own,
 * already-fixed {status,time,version} contract.
 */
function buildTestApp(notifier?: Notifier) {
  const logger = pino({ level: 'silent' })
  const app = new Hono()

  app.get('/boom-app-error', () => {
    throw new AppError('not_found', 404, 'thing not found', { id: 42 })
  })
  app.get('/boom-rate-limited', () => {
    throw new AppError('rate_limited', 429, 'slow down', undefined, { 'Retry-After': '17' })
  })
  app.get('/boom-unexpected', () => {
    throw new Error('leaked secret detail')
  })

  app.get('/boom-db-full', () => {
    throw Object.assign(
      new Error('remaining connection slots are reserved for roles with the SUPERUSER attribute'),
      { code: '53300' },
    )
  })

  app.get('/boom-db-starting', () => {
    throw Object.assign(new Error('the database system is starting up'), { code: '57P03' })
  })
  app.get('/boom-pool-timeout', () => {
    // pg-pool: plain Error without code when no pool slot frees up in time.
    throw new Error('timeout exceeded when trying to connect')
  })

  app.onError(createErrorHandler(logger, notifier))
  return app
}

describe('error handler', () => {
  it('maps AppError to the uniform error envelope with its declared status', async () => {
    const app = buildTestApp()
    const res = await app.request('/boom-app-error')

    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({
      error: { code: 'not_found', message: 'thing not found', details: { id: 42 } },
    })
  })

  it('sets the headers carried by an AppError', async () => {
    const res = await buildTestApp().request('/boom-rate-limited')

    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('17')
  })

  it('maps an unexpected error to a generic 500 without leaking its message', async () => {
    const app = buildTestApp()
    const res = await app.request('/boom-unexpected')

    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body).toEqual({ error: { code: 'internal_error', message: 'Internal server error' } })
    expect(JSON.stringify(body)).not.toContain('leaked secret detail')
  })

  it('maps an exhausted PostgreSQL connection limit (53300) to 503 with Retry-After', async () => {
    const app = buildTestApp()
    const res = await app.request('/boom-db-full')

    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('30')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    const body = await res.json()
    expect(body).toEqual({
      error: { code: 'service_unavailable', message: 'Service temporarily unavailable' },
    })
    expect(JSON.stringify(body)).not.toContain('SUPERUSER')
  })

  it('reports an exhausted connection limit once per window, without touching the database', async () => {
    const notifier = {
      enabled: true,
      reportSourceHealth: vi.fn(),
      reportSchedulerHealth: vi.fn(),
      report: vi.fn(),
      reportWithoutCooldown: vi.fn(() => Promise.resolve(true)),
    } satisfies Notifier
    const app = buildTestApp(notifier)

    await app.request('/boom-db-full')
    await app.request('/boom-db-full')

    expect(notifier.reportWithoutCooldown).toHaveBeenCalledTimes(1)
    expect(notifier.report).not.toHaveBeenCalled()
  })

  it.each(['/boom-db-starting', '/boom-pool-timeout'])(
    'maps %s (57P03 / local pool timeout) to 503 as well',
    async (path) => {
      const app = buildTestApp()
      const res = await app.request(path)

      expect(res.status).toBe(503)
      expect(await res.json()).toEqual({
        error: { code: 'service_unavailable', message: 'Service temporarily unavailable' },
      })
    },
  )

  it('frees the alert window again when sending the mail failed', async () => {
    const notifier = {
      enabled: true,
      reportSourceHealth: vi.fn(),
      reportSchedulerHealth: vi.fn(),
      report: vi.fn(),
      reportWithoutCooldown: vi.fn(() => Promise.resolve(false)),
    } satisfies Notifier
    const app = buildTestApp(notifier)

    await app.request('/boom-db-full')
    await vi.waitFor(() => expect(notifier.reportWithoutCooldown).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setImmediate(resolve))
    await app.request('/boom-db-full')

    expect(notifier.reportWithoutCooldown).toHaveBeenCalledTimes(2)
  })
})

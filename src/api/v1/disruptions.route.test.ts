// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'
import pino from 'pino'
import { describe, expect, it } from 'vitest'

import { createApp } from '../../app/app.js'
import { lifecycleQuerySchema } from './shared/query-params.js'
import type { DB } from '../../platform/database/types.js'

/**
 * Query validation runs before the handler touches the database, so these
 * exercise the real route without Postgres (same trick as app.test.ts). A
 * request that reached the database would fail loudly on the empty stub
 * rather than passing quietly.
 */
const app = createApp({
  db: {} as Kysely<DB>,
  logger: pino({ level: 'silent' }),
})

async function get(query: string): Promise<{ status: number; body: unknown }> {
  const res = await app.request(`/v1/disruptions${query}`)
  return { status: res.status, body: await res.json() }
}

describe('GET /v1/disruptions query validation', () => {
  it('rejects a list with one invalid element instead of silently filtering it out', async () => {
    const { status, body } = await get('?line_ids=12,abc')

    expect(status).toBe(400)
    expect(body).toMatchObject({ error: { code: 'invalid_query' } })
  })

  it('rejects an all-invalid list instead of dropping the filter entirely', async () => {
    // The worst of the old behaviour: no valid id survived, the filter was
    // discarded, and the response was an unfiltered 200.
    const { status, body } = await get('?line_ids=abc')

    expect(status).toBe(400)
    expect(body).toMatchObject({ error: { code: 'invalid_query' } })
  })

  it('rejects non-positive and non-integer line ids', async () => {
    expect((await get('?line_ids=0')).status).toBe(400)
    expect((await get('?line_ids=-1')).status).toBe(400)
    expect((await get('?line_ids=1.5')).status).toBe(400)
  })

  it('rejects a line id list beyond the documented maximum', async () => {
    const tooMany = Array.from({ length: 101 }, (_, i) => i + 1).join(',')

    expect((await get(`?line_ids=${tooMany}`)).status).toBe(400)
  })

  it('rejects a date the JS Date parser would otherwise accept', async () => {
    // `new Date('2026')` is a valid Date, which is exactly why the old
    // check let it through despite promising ISO 8601.
    expect((await get('?from=2026')).status).toBe(400)
    expect((await get('?from=abc')).status).toBe(400)
    expect((await get('?from=2026-08-01T00:00')).status).toBe(400)
  })

  it('rejects an impossible calendar date rather than rolling it forward', async () => {
    // `new Date('2026-02-31')` silently becomes 3 March.
    expect((await get('?from=2026-02-31')).status).toBe(400)
  })

  it('rejects an unknown lifecycle value instead of dropping the filter', async () => {
    const { status, body } = await get('?lifecycle=active,soon')

    expect(status).toBe(400)
    expect(body).toMatchObject({ error: { code: 'invalid_query' } })
    expect(JSON.stringify(body)).toContain('`lifecycle`')
  })

  it('names the offending parameter in the error message', async () => {
    const { body } = await get('?to=nope')

    expect(JSON.stringify(body)).toContain('`to`')
  })

  it('answers a zod-level rejection with the documented envelope, not a raw ZodError', async () => {
    // per_page exceeds MAX_PER_PAGE. Before the router's defaultHook this
    // returned @hono/zod-openapi's own {success:false,error:...} shape,
    // which no route documents.
    const { status, body } = await get('?per_page=999')

    expect(status).toBe(400)
    expect(body).toMatchObject({ error: { code: 'invalid_query' } })
    expect(body).not.toHaveProperty('success')
  })

  it('rejects an unknown enum value through the same envelope', async () => {
    const { status, body } = await get('?status=bogus')

    expect(status).toBe(400)
    expect(body).toMatchObject({ error: { code: 'invalid_query' } })
  })
})

describe('lifecycle query parameter', () => {
  const parse = (value: string | undefined) => lifecycleQuerySchema.parse(value)

  it('accepts every combination of the three display states, normalised and ordered', () => {
    expect(parse('active')).toEqual(['active'])
    expect(parse('planned')).toEqual(['planned'])
    expect(parse('ended')).toEqual(['ended'])
    expect(parse('planned,active')).toEqual(['active', 'planned'])
    expect(parse('ended,active')).toEqual(['active', 'ended'])
    expect(parse('ended,planned')).toEqual(['planned', 'ended'])
    expect(parse('ended, planned,ended')).toEqual(['planned', 'ended'])
  })

  it('keeps `current` as the alias for active + planned', () => {
    expect(parse('current')).toEqual(['active', 'planned'])
    expect(parse('current,active')).toEqual(['active', 'planned'])
  })

  it('treats all three states, or nothing, as no filter', () => {
    expect(parse('active,planned,ended')).toBeUndefined()
    expect(parse('current,ended')).toBeUndefined()
    expect(parse('')).toBeUndefined()
    expect(parse(undefined)).toBeUndefined()
  })
})

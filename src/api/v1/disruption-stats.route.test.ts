// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'
import pino from 'pino'
import { describe, expect, it } from 'vitest'

import { createApp } from '../../app/app.js'
import type { DB } from '../../platform/database/types.js'

/**
 * Query validation runs before the handler touches the database (same trick
 * as disruptions.route.test.ts): a request that reached the empty stub would
 * fail with a 500 instead of the asserted 400.
 */
const app = createApp({
  db: {} as Kysely<DB>,
  logger: pino({ level: 'silent' }),
})

async function get(query: string): Promise<{ status: number; body: unknown }> {
  const res = await app.request(`/v1/disruptions/stats${query}`)
  return { status: res.status, body: await res.json() }
}

describe('GET /v1/disruptions/stats query validation', () => {
  it('rejects an unknown type', async () => {
    const { status, body } = await get('?type=acute,unknown')
    expect(status).toBe(400)
    expect(body).toMatchObject({ error: { code: 'invalid_query' } })
  })

  it('rejects an unknown interval', async () => {
    expect((await get('?interval=year')).status).toBe(400)
  })

  it('rejects top_lines outside 1..50', async () => {
    expect((await get('?top_lines=0')).status).toBe(400)
    expect((await get('?top_lines=51')).status).toBe(400)
    expect((await get('?top_lines=abc')).status).toBe(400)
  })

  it('rejects invalid line ids and station ids', async () => {
    expect((await get('?line_ids=12,abc')).status).toBe(400)
    expect((await get('?station_id=abc')).status).toBe(400)
    expect((await get('?station_id=0')).status).toBe(400)
  })

  it('rejects an empty, inverted or too long window', async () => {
    expect((await get('?from=2026-08-01&to=2026-08-01')).status).toBe(400)
    expect((await get('?from=2026-08-02&to=2026-08-01')).status).toBe(400)
    const { status, body } = await get('?from=2020-01-01&to=2026-01-01')
    expect(status).toBe(400)
    expect(body).toMatchObject({
      error: { code: 'invalid_query', details: { issues: [{ path: 'from' }] } },
    })
  })

  it('rejects station_id combined with a provider without stop references', async () => {
    const { status, body } = await get('?station_id=1&provider=oebb')
    expect(status).toBe(400)
    expect(body).toMatchObject({
      error: { code: 'invalid_query', details: { issues: [{ path: 'station_id' }] } },
    })
  })
})

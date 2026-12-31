// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { DB } from '../../platform/database/types.js'
import { recordSourceError, recordSourceSuccess } from '../source-health/source-status.js'
import type { JourneyPlanResult, JourneyQuery } from './domain/journey.js'
import type { PlaceSearchResult } from './domain/place.js'
import { ROUTING_SOURCE, withRoutingSourceStatus } from './routing-source-status.js'

vi.mock('../source-health/source-status.js', () => ({
  recordSourceSuccess: vi.fn(),
  recordSourceError: vi.fn(),
}))

const db = {} as Kysely<DB>
const query = {} as JourneyQuery

function wrap(plan: JourneyPlanResult, places: PlaceSearchResult) {
  return withRoutingSourceStatus(db, {
    plan: vi.fn().mockResolvedValue(plan),
    findPlaces: vi.fn().mockResolvedValue(places),
  })
}

beforeEach(() => {
  vi.mocked(recordSourceSuccess).mockReset().mockResolvedValue()
  vi.mocked(recordSourceError).mockReset().mockResolvedValue()
})

describe('withRoutingSourceStatus', () => {
  it('records a success for journeys, places and an unknown stop', async () => {
    await wrap({ ok: true, journeys: [] }, { ok: true, places: [] }).plan(query)
    await wrap({ ok: false, reason: 'unknown_place' }, { ok: true, places: [] }).plan(query)
    await wrap({ ok: true, journeys: [] }, { ok: true, places: [] }).findPlaces('Prater')
    expect(recordSourceSuccess).toHaveBeenCalledTimes(3)
    expect(recordSourceSuccess).toHaveBeenCalledWith(db, ROUTING_SOURCE, 'wiener-linien')
    expect(recordSourceError).not.toHaveBeenCalled()
  })

  it('records an error when the source is unavailable and passes the result on', async () => {
    const client = wrap({ ok: false, reason: 'unavailable' }, { ok: false, reason: 'unavailable' })
    expect(await client.plan(query)).toEqual({ ok: false, reason: 'unavailable' })
    expect(await client.findPlaces('Prater')).toEqual({ ok: false, reason: 'unavailable' })
    expect(recordSourceError).toHaveBeenCalledTimes(2)
  })

  it('never lets bookkeeping fail a search', async () => {
    vi.mocked(recordSourceSuccess).mockRejectedValue(new Error('db down'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const result = await wrap({ ok: true, journeys: [] }, { ok: true, places: [] }).plan(query)
    expect(result).toEqual({ ok: true, journeys: [] })
  })
})

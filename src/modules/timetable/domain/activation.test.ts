// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { decideActivation, expiryState } from './activation.js'

const current = { validFrom: '2025-12-14', validTo: '2026-12-12', tripCount: 1000 }
const next = { validFrom: '2026-12-13', validTo: '2027-12-11', tripCount: 1000 }

describe('decideActivation', () => {
  it('activates the first feed and an update of the current one', () => {
    expect(
      decideActivation({
        today: '2026-12-01',
        active: null,
        candidate: current,
        minTripRatio: 0.8,
      }),
    ).toEqual({ action: 'activate' })
    expect(
      decideActivation({
        today: '2026-12-01',
        active: current,
        candidate: { ...current, tripCount: 900 },
        minTripRatio: 0.8,
      }),
    ).toEqual({ action: 'activate' })
  })

  it('keeps today’s timetable while the next year is not due yet', () => {
    expect(
      decideActivation({
        today: '2026-12-01',
        active: current,
        candidate: next,
        minTripRatio: 0.8,
      }),
    ).toEqual({ action: 'skip', reason: 'future' })
  })

  it('takes the next year once the current one has run out', () => {
    expect(
      decideActivation({
        today: '2026-12-13',
        active: current,
        candidate: next,
        minTripRatio: 0.8,
      }),
    ).toEqual({ action: 'activate' })
  })

  it('rejects a truncated, empty or older feed', () => {
    expect(
      decideActivation({
        today: '2026-12-01',
        active: current,
        candidate: { ...current, tripCount: 10 },
        minTripRatio: 0.8,
      }),
    ).toEqual({ action: 'skip', reason: 'too_few_trips' })
    expect(
      decideActivation({
        today: '2026-12-01',
        active: current,
        candidate: { validFrom: null, validTo: null, tripCount: 0 },
        minTripRatio: 0.8,
      }),
    ).toEqual({ action: 'skip', reason: 'empty' })
    expect(
      decideActivation({
        today: '2026-12-13',
        active: next,
        candidate: current,
        minTripRatio: 0.8,
      }),
    ).toEqual({ action: 'skip', reason: 'expired' })
  })
})

describe('expiryState', () => {
  it('distinguishes ok, ending, expired and not yet valid', () => {
    expect(expiryState(current, '2026-11-01', '2026-11-15')).toEqual({
      state: 'ok',
      validTo: '2026-12-12',
    })
    expect(expiryState(current, '2026-12-01', '2026-12-15')).toEqual({
      state: 'ending',
      validTo: '2026-12-12',
    })
    expect(expiryState(current, '2026-12-13', '2026-12-27')).toEqual({
      state: 'expired',
      validTo: '2026-12-12',
    })
    expect(expiryState(next, '2026-12-01', '2026-12-15')).toEqual({
      state: 'not_started',
      validFrom: '2026-12-13',
    })
    expect(expiryState(null, '2026-12-01', '2026-12-15')).toEqual({ state: 'none' })
  })
})

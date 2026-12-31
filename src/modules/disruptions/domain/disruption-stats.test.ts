// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import {
  DEFAULT_STATS_RANGE_DAYS,
  MAX_STATS_RANGE_DAYS,
  resolveStatsInterval,
  resolveStatsRange,
  validateStatsRange,
} from './disruption-stats.js'

const DAY_MS = 24 * 60 * 60 * 1000
const base = new Date('2026-01-01T00:00:00Z')
const plusDays = (days: number) => new Date(base.getTime() + days * DAY_MS)

describe('resolveStatsInterval', () => {
  it('keeps an explicit interval', () => {
    expect(resolveStatsInterval('month', base, plusDays(3))).toBe('month')
  })

  it('picks day, week or month for auto by span', () => {
    expect(resolveStatsInterval('auto', base, plusDays(62))).toBe('day')
    expect(resolveStatsInterval('auto', base, plusDays(63))).toBe('week')
    expect(resolveStatsInterval('auto', base, plusDays(366))).toBe('week')
    expect(resolveStatsInterval('auto', base, plusDays(367))).toBe('month')
  })
})

describe('resolveStatsRange', () => {
  const now = new Date('2026-11-03T12:34:56.789Z')

  it('defaults to the last 90 days, rounded down to the minute', () => {
    const { from, to } = resolveStatsRange(undefined, undefined, now)
    expect(to.toISOString()).toBe('2026-11-03T12:34:00.000Z')
    expect(to.getTime() - from.getTime()).toBe(DEFAULT_STATS_RANGE_DAYS * DAY_MS)
  })

  it('keeps explicit bounds', () => {
    expect(resolveStatsRange(base, plusDays(1), now)).toEqual({ from: base, to: plusDays(1) })
  })

  it('derives from relative to an explicit to', () => {
    const { from } = resolveStatsRange(undefined, plusDays(100), now)
    expect(from).toEqual(plusDays(100 - DEFAULT_STATS_RANGE_DAYS))
  })
})

describe('validateStatsRange', () => {
  it('accepts a normal window', () => {
    expect(validateStatsRange(base, plusDays(30))).toBeNull()
    expect(validateStatsRange(base, plusDays(MAX_STATS_RANGE_DAYS))).toBeNull()
  })

  it('rejects empty, inverted and too long windows', () => {
    expect(validateStatsRange(base, base)).toMatch(/before/)
    expect(validateStatsRange(plusDays(1), base)).toMatch(/before/)
    expect(validateStatsRange(base, plusDays(MAX_STATS_RANGE_DAYS + 1))).toMatch(/at most/)
  })
})

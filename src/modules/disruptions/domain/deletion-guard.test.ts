// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { isDeletionSafe } from './deletion-guard.js'

/**
 * Ported case-for-case from the legacy tests/DeletionGuardTest.php
 * (legacy system).
 */
describe('isDeletionSafe', () => {
  it('allows a small deletion ratio (normal fluctuation)', () => {
    expect(isDeletionSafe(100, 10)).toBe(true)
  })

  it('blocks a large deletion ratio (feed regression / broken feed)', () => {
    expect(isDeletionSafe(100, 90)).toBe(false)
  })

  it('is safe exactly at the 50% default threshold (boundary inclusive)', () => {
    expect(isDeletionSafe(100, 50)).toBe(true)
  })

  it('is blocked just over the 50% default threshold', () => {
    expect(isDeletionSafe(100, 51)).toBe(false)
  })

  it('is always safe for a tiny active set below the absolute threshold', () => {
    expect(isDeletionSafe(3, 3)).toBe(true)
  })

  it('is always safe for an active set exactly at the absolute threshold boundary', () => {
    expect(isDeletionSafe(5, 5)).toBe(true)
  })

  it('applies the ratio check once the active set is just above the absolute threshold', () => {
    expect(isDeletionSafe(6, 6)).toBe(false)
  })

  it('is always safe when nothing would be deleted', () => {
    expect(isDeletionSafe(1000, 0)).toBe(true)
  })

  it('honors a custom, stricter ratio', () => {
    expect(isDeletionSafe(100, 20, { maxDeletedRatio: 0.1 })).toBe(false)
  })

  it('honors a custom, looser ratio', () => {
    expect(isDeletionSafe(100, 20, { maxDeletedRatio: 0.3 })).toBe(true)
  })
})

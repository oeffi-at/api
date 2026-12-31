// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { deriveFailureStatus } from './weather-status.js'

/**
 * Ported from the legacy tests/WeatherServiceTest.php scenarios
 * (legacy system) — the ok/stale/error state machine.
 */
describe('deriveFailureStatus', () => {
  it('is "error" when no previously valid value was ever cached (first-ever failure)', () => {
    expect(deriveFailureStatus(false)).toBe('error')
  })

  it('is "stale" when a previously valid value exists (degrades, does not erase it)', () => {
    expect(deriveFailureStatus(true)).toBe('stale')
  })
})

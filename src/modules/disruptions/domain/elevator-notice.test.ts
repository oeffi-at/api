// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { classifyElevatorNotice } from './elevator-notice.js'

describe('classifyElevatorNotice', () => {
  it('treats the newsList "Aufzugsservice" category (-1) as maintenance', () => {
    expect(classifyElevatorNotice('elevator', -1)).toBe('maintenance')
  })

  it('treats the trafficInfoList "Aufzugsstörungen" categories (1, 9701) as outage', () => {
    expect(classifyElevatorNotice('elevator', 1)).toBe('outage')
    expect(classifyElevatorNotice('elevator', 9701)).toBe('outage')
  })

  it('is null for every non-elevator kind, whatever the category', () => {
    expect(classifyElevatorNotice('disruption', 1)).toBeNull()
    expect(classifyElevatorNotice('construction', -1)).toBeNull()
  })

  it('never guesses for an elevator from an unknown category', () => {
    expect(classifyElevatorNotice('elevator', 42)).toBeNull()
  })
})

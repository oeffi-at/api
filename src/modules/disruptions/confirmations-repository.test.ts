// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { hashClientIp } from './confirmations-repository.js'

/**
 * `recordConfirmation` itself needs a real DB (transaction, insert/update) —
 * covered in tests/integration/disruption-confirmations.integration.test.ts.
 * Only the pure hashing function is unit-tested here.
 */
describe('hashClientIp', () => {
  it('never returns the raw IP', () => {
    expect(hashClientIp('203.0.113.42')).not.toContain('203.0.113.42')
  })

  it('is not a plain hash that could be found by trying addresses', () => {
    const plain = createHash('sha256').update('203.0.113.42').digest('hex')
    expect(hashClientIp('203.0.113.42')).not.toBe(plain)
  })

  it('is deterministic for the same input', () => {
    expect(hashClientIp('203.0.113.42')).toBe(hashClientIp('203.0.113.42'))
  })

  it('differs for different inputs', () => {
    expect(hashClientIp('203.0.113.42')).not.toBe(hashClientIp('203.0.113.43'))
  })
})

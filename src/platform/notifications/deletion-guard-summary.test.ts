// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import {
  DELETION_GUARD_MESSAGE_PREFIX,
  formatDisruptionDeletionGuardMessage,
  parseDisruptionDeletionGuardMessage,
} from './deletion-guard-summary.js'

describe('disruption deletion-guard message', () => {
  const midnight = {
    activeBefore: 42,
    expectedExpired: 0,
    identityRetired: 0,
    guardEligible: 42,
    unexpectedMissing: 31,
  }

  it('names the numbers the guard decided on, including the ratio', () => {
    const message = formatDisruptionDeletionGuardMessage(midnight)

    expect(message.startsWith(DELETION_GUARD_MESSAGE_PREFIX)).toBe(true)
    expect(message).toContain('31 von 42')
    expect(message).toContain('(74%)')
    expect(message).toContain('regulaer abgelaufen: 0')
  })

  it('round-trips through the parser', () => {
    const withExpiries = {
      activeBefore: 42,
      expectedExpired: 25,
      identityRetired: 0,
      guardEligible: 17,
      unexpectedMissing: 9,
    }

    expect(
      parseDisruptionDeletionGuardMessage(formatDisruptionDeletionGuardMessage(midnight)),
    ).toEqual(midnight)
    expect(
      parseDisruptionDeletionGuardMessage(formatDisruptionDeletionGuardMessage(withExpiries)),
    ).toEqual(withExpiries)
  })

  it('returns null for any other wording', () => {
    expect(parseDisruptionDeletionGuardMessage(null)).toBeNull()
    expect(
      parseDisruptionDeletionGuardMessage(
        'Massenloeschung uebersprungen: zu viele Haltestellen fehlten im neuen Datensatz, wirkt wie ein unvollstaendiger Feed.',
      ),
    ).toBeNull()
    expect(
      parseDisruptionDeletionGuardMessage(
        'Massenloeschung uebersprungen: 831 von 877 aktiven Stoerungen (95%) waeren beendet worden, wirkt wie ein unvollstaendiger Feed.',
      ),
    ).toBeNull()
  })
})

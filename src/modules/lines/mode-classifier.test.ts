// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { classifyLineMode } from './mode-classifier.js'
import type { ModeCandidate } from './mode-classifier.js'

// Mirrors the exact seed rows from
// src/platform/database/migrations/20260816130000_wiener_linien_core_schema.ts
// (patterns ported from legacy misc/wienerlinien.sql's line_type table),
// in the same sort_order as seeded — doubles as a check that those seeded
// patterns actually classify the expected real-world line names.
const U_BAHN: ModeCandidate = { id: 1, namePattern: '^U[1-9][0-9]*$' }
const TRAM: ModeCandidate = { id: 2, namePattern: '^([1-9][0-9]?|[A-Z])$' }
const BADNER_BAHN: ModeCandidate = { id: 3, namePattern: '^WLB$' }
const BUS: ModeCandidate = { id: 4, namePattern: '^[1-9][0-9]*[A-Z]$' }
const REGIONALBUS: ModeCandidate = { id: 5, namePattern: '^[1-9][0-9][0-9]$' }
const NIGHTLINE: ModeCandidate = { id: 6, namePattern: '^N[1-9][0-9]*$' }
const S_BAHN: ModeCandidate = { id: 7, namePattern: '^S[1-9][0-9]*$' }
const OEBB: ModeCandidate = { id: 8, namePattern: null }

const ALL_MODES = [U_BAHN, TRAM, BADNER_BAHN, BUS, REGIONALBUS, NIGHTLINE, S_BAHN, OEBB]

describe('classifyLineMode', () => {
  it('classifies a U-Bahn line', () => {
    expect(classifyLineMode('U1', ALL_MODES)).toBe(U_BAHN.id)
    expect(classifyLineMode('U6', ALL_MODES)).toBe(U_BAHN.id)
  })

  it('classifies a tram line by 1-2 digit number', () => {
    expect(classifyLineMode('1', ALL_MODES)).toBe(TRAM.id)
    expect(classifyLineMode('49', ALL_MODES)).toBe(TRAM.id)
  })

  it('classifies a tram line by a single letter', () => {
    expect(classifyLineMode('D', ALL_MODES)).toBe(TRAM.id)
    expect(classifyLineMode('O', ALL_MODES)).toBe(TRAM.id)
  })

  it('classifies a city bus line (digits + trailing letter)', () => {
    expect(classifyLineMode('13A', ALL_MODES)).toBe(BUS.id)
  })

  it('classifies a regional bus line (exactly 3 digits)', () => {
    expect(classifyLineMode('316', ALL_MODES)).toBe(REGIONALBUS.id)
  })

  it('classifies the Badner Bahn', () => {
    expect(classifyLineMode('WLB', ALL_MODES)).toBe(BADNER_BAHN.id)
  })

  it('classifies an S-Bahn line', () => {
    expect(classifyLineMode('S1', ALL_MODES)).toBe(S_BAHN.id)
  })

  it('classifies a NightLine bus', () => {
    expect(classifyLineMode('N25', ALL_MODES)).toBe(NIGHTLINE.id)
  })

  it('never matches a mode with no pattern (e.g. ÖBB)', () => {
    expect(classifyLineMode('RJ123', ALL_MODES)).toBeNull()
  })

  it('returns null for a name matching no pattern (never guessed)', () => {
    expect(classifyLineMode('???', ALL_MODES)).toBeNull()
  })

  it('tolerates an invalid regex pattern on a candidate without throwing', () => {
    const broken: ModeCandidate = { id: 99, namePattern: '(unterminated' }
    expect(classifyLineMode('1', [broken, TRAM])).toBe(TRAM.id)
  })
})

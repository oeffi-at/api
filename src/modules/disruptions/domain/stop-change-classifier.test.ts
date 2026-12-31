// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { classifyStopChange } from './stop-change-classifier.js'

/**
 * Fixture cases sourced from real production titles (2026-08-23 DB check)
 * plus two deliberate negative cases guarding the narrow scoping — see
 * docs/adr/0014-stop-change-classification.md.
 */
describe('classifyStopChange', () => {
  it('classifies a permanent stop closure as a stop change', () => {
    expect(
      classifyStopChange(
        'Haltestelle Stadionbrücke im Rahmen des Straßenbahn-Neubaus der Linie 18 aufgelassen. Bitte auf nahegelegene Haltestellen ausweichen.',
      ),
    ).toBe(true)
  })

  it('classifies another permanent stop closure as a stop change', () => {
    expect(
      classifyStopChange(
        'Haltestelle Parlament zur Beschleunigung der Straßenbahnlinien dauerhaft aufgelassen. Bitte auf nahegelegene Haltestellen ausweichen.',
      ),
    ).toBe(true)
  })

  it('classifies a stop relocation as a stop change, tolerating embedded newlines', () => {
    expect(classifyStopChange('Haltestelle\nverlegt\nnach Obere\nAugartenstr. 42')).toBe(true)
  })

  it('classifies a compound title mentioning both construction and a stop closure as a stop change', () => {
    expect(classifyStopChange('Bauarbeiten\nHaltestelle aufgelassen')).toBe(true)
  })

  it('does NOT classify a bare "Kein Betrieb" title as a stop change (temporary construction pause, not a relocation/closure)', () => {
    expect(classifyStopChange('Gleisbauarbeiten\nKein Betrieb')).toBe(false)
  })

  it('does NOT classify a regular construction title as a stop change', () => {
    expect(classifyStopChange('Gleisarbeiten zwischen A und B')).toBe(false)
  })

  it('does NOT classify a regular elevator title as a stop change', () => {
    expect(classifyStopChange('Aufzug Karlsplatz außer Betrieb')).toBe(false)
  })

  it('does NOT classify "verlegt" without "Haltestelle" as a stop change', () => {
    expect(classifyStopChange('Fahrplanwechsel verlegt auf nächste Woche')).toBe(false)
  })

  it('does NOT classify "Haltestelle" without aufgelassen/verlegt as a stop change', () => {
    expect(classifyStopChange('Haltestelle Parlament wird umgebaut')).toBe(false)
  })

  // ADR-0016: resolves the open question left in ADR-0014 §2 — the first
  // real "Umbenennung" title observed in production (2026-08-30).
  it('classifies a stop renaming as a stop change', () => {
    expect(
      classifyStopChange(
        'D, 1, 2, 46, 49, 71, N25, N38, N46, N60, N66: Umbenennung einer Haltestelle',
      ),
    ).toBe(true)
  })

  it('classifies the alternate "umbenannt" wording as a stop change', () => {
    expect(classifyStopChange('Haltestelle Burggasse wurde umbenannt')).toBe(true)
  })

  it('does NOT classify "Umbenennung" without "Haltestelle" as a stop change', () => {
    expect(classifyStopChange('18, 77A, 78A, 80A: Umbenennung einer Linie')).toBe(false)
  })
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { DISRUPTION_KIND, classifyDisruptionKind } from './kind-classifier.js'

/**
 * Ported case-for-case from the legacy
 * tests/DisruptionKindClassifierTest.php (legacy system).
 */
describe('classifyDisruptionKind', () => {
  it('classifies category -1 (aufzugsservice) as elevator', () => {
    expect(classifyDisruptionKind(-1, 'Aufzug Karlsplatz außer Betrieb', null)).toBe(
      DISRUPTION_KIND.ELEVATOR,
    )
  })

  it('classifies category 9701 as elevator regardless of resume time', () => {
    expect(classifyDisruptionKind(9701, 'Aufzugsstörung Station X', 1_700_000_000)).toBe(
      DISRUPTION_KIND.ELEVATOR,
    )
  })

  it('classifies category 13296 with "arbeiten" in the title as construction (Gleisarbeiten)', () => {
    expect(classifyDisruptionKind(13296, 'Gleisarbeiten zwischen A und B', null)).toBe(
      DISRUPTION_KIND.CONSTRUCTION,
    )
  })

  it('classifies category 13296 with "Bauarbeiten" in the title as construction', () => {
    expect(classifyDisruptionKind(13296, 'Bauarbeiten am Bahnhof', null)).toBe(
      DISRUPTION_KIND.CONSTRUCTION,
    )
  })

  it('falls back to disruption for category 13296 without "arbeiten" in the title', () => {
    expect(classifyDisruptionKind(13296, 'Neue Fahrplaninformation', null)).toBe(
      DISRUPTION_KIND.DISRUPTION,
    )
  })

  it('classifies category 1 (Aufzugsstörungen) as elevator', () => {
    expect(classifyDisruptionKind(1, 'Aufzug außer Betrieb', null)).toBe(DISRUPTION_KIND.ELEVATOR)
  })

  it('classifies category 99 (Bauarbeiten) as construction', () => {
    expect(classifyDisruptionKind(99, 'Streckensperre', null)).toBe(DISRUPTION_KIND.CONSTRUCTION)
  })

  it('classifies category 2 (Störung Lang) without resume_time as construction', () => {
    expect(classifyDisruptionKind(2, 'Langzeitbaustelle U4', null)).toBe(
      DISRUPTION_KIND.CONSTRUCTION,
    )
  })

  it('classifies category 2 (Störung Lang) WITH resume_time as a regular disruption', () => {
    expect(classifyDisruptionKind(2, 'Störung U4', 1_700_000_000)).toBe(DISRUPTION_KIND.DISRUPTION)
  })

  it('classifies category 3 (Störung Kurz) as a regular disruption', () => {
    expect(classifyDisruptionKind(3, 'Kurzfristige Störung', null)).toBe(DISRUPTION_KIND.DISRUPTION)
  })

  it('never guesses construction/elevator for an unknown category', () => {
    expect(classifyDisruptionKind(42, 'Unbekannte Kategorie', null)).toBe(
      DISRUPTION_KIND.DISRUPTION,
    )
  })

  it('classifies category -2 (ÖBB baustelle) as construction', () => {
    expect(classifyDisruptionKind(-2, 'A1 Westbahn (13.04.2026 - 27.05.2026)', null)).toBe(
      DISRUPTION_KIND.CONSTRUCTION,
    )
  })

  it('classifies category -3 (ÖBB streckeninfo) as a regular disruption', () => {
    expect(classifyDisruptionKind(-3, 'Verspätungen auf der Westbahnstrecke', null)).toBe(
      DISRUPTION_KIND.DISRUPTION,
    )
  })

  // ADR-0017: the construction-title override used to be gated to category
  // 13296 (the news feed) — WL's real-time feed (trafficInfoList) assigns
  // the same short-disruption category (3) to roadwork closures and to
  // unrelated acute blockages, so relying on category alone misclassified
  // real "Bauarbeiten…"-titled entries as acute. These cases are taken
  // verbatim from titles observed in the live feed.
  it('classifies category 3 with "Bauarbeiten" in the title as construction (real-time feed)', () => {
    expect(classifyDisruptionKind(3, 'Bauarbeiten\nBetrieb ab Stephansplatz >', null)).toBe(
      DISRUPTION_KIND.CONSTRUCTION,
    )
  })

  it('classifies category 3 with "Gleisbauarbeiten" in the title as construction', () => {
    expect(classifyDisruptionKind(3, 'Gleisbauarbeiten\nkein Betrieb', null)).toBe(
      DISRUPTION_KIND.CONSTRUCTION,
    )
  })

  it('classifies category 2 WITH resume_time as construction when titled "Straßenbauarbeiten"', () => {
    expect(classifyDisruptionKind(2, 'Straßenbauarbeiten', 1_700_000_000)).toBe(
      DISRUPTION_KIND.CONSTRUCTION,
    )
  })

  it('does NOT classify a rescue-operation blockage as construction', () => {
    expect(classifyDisruptionKind(3, 'Fahrtbehinderung\nwegen Rettungseinsatz', null)).toBe(
      DISRUPTION_KIND.DISRUPTION,
    )
  })

  it('does NOT classify "Aufräumarbeiten" as construction (narrower pattern, guards against false positives)', () => {
    expect(classifyDisruptionKind(3, 'Aufräumarbeiten nach Unfall', null)).toBe(
      DISRUPTION_KIND.DISRUPTION,
    )
  })
})

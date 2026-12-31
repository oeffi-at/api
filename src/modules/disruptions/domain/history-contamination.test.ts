// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { planHistorySplit } from './history-contamination.js'

function version(
  versionNo: number,
  title: string,
  minute: number,
  importRunId: number | null = versionNo,
) {
  return {
    versionNo,
    title,
    description: title,
    validFrom: new Date(Date.UTC(2026, 8, 27, 12, minute, 2)),
    importRunId,
  }
}

describe('planHistorySplit', () => {
  it('cuts the live line-18 history after the rescue operation (first mixing tick 12:35:02)', () => {
    const plan = planHistorySplit([
      version(1, 'Fahrtbehinderung\nwegen Rettungseinsatz', 30),
      version(2, 'Fahrtbehinderung\nwegen Polizeieinsatz', 35),
      version(3, 'Fahrtbehinderung\nwegen Polizeieinsatz', 50),
      version(4, 'Veranstaltung\nBetrieb ab Schlachthausgasse', 60),
    ])
    expect(plan.cut).toEqual({
      keepThroughVersion: 1,
      firstForeignVersion: 2,
      divergedAt: new Date('2026-09-27T12:35:02.000Z'),
      divergedImportRunId: 2,
    })
    expect(plan.segments).toEqual([
      { fromVersion: 1, toVersion: 1, causes: ['rescue'] },
      { fromVersion: 2, toVersion: 3, causes: ['police'] },
      { fromVersion: 4, toVersion: 4, causes: ['event'] },
    ])
    expect(plan.alternating).toBe(false)
  })

  it('supports iterative repair: the moved remainder is cut again', () => {
    const remainder = planHistorySplit([
      version(1, 'Fahrtbehinderung\nwegen Polizeieinsatz', 35),
      version(2, 'Fahrtbehinderung\nwegen Polizeieinsatz', 50),
      version(3, 'Veranstaltung\nBetrieb ab Schlachthausgasse', 60),
    ])
    expect(remainder.cut?.keepThroughVersion).toBe(2)
    const last = planHistorySplit([version(1, 'Veranstaltung\nBetrieb ab Schlachthausgasse', 60)])
    expect(last.cut).toBeNull()
  })

  it('keeps versions without a recognisable cause in the current segment', () => {
    const plan = planHistorySplit([
      version(1, 'Verkehrsunfall', 0),
      version(2, 'Züge halten\nin der Tokiostraße', 10),
      version(3, 'Fahrtbehinderung\nFremder Verkehrsunfall', 20),
    ])
    expect(plan.cut).toBeNull()
    expect(plan.segments).toHaveLength(1)
  })

  it('does not cut when the history never names a cause', () => {
    expect(
      planHistorySplit([version(1, 'Züge halten', 0), version(2, 'Busse halten', 5)]).cut,
    ).toBeNull()
  })

  it('flags an alternating history that needs a human look', () => {
    const plan = planHistorySplit([
      version(1, 'Gleisbauarbeiten', 0),
      version(2, 'Fremder Verkehrsunfall', 5),
      version(3, 'Gleisbauarbeiten', 10),
    ])
    expect(plan.alternating).toBe(true)
    expect(plan.cut?.keepThroughVersion).toBe(1)
  })

  it('orders by version number, not by input order', () => {
    const plan = planHistorySplit([
      version(2, 'Veranstaltung', 5),
      version(1, 'Rettungseinsatz', 0),
    ])
    expect(plan.cut?.firstForeignVersion).toBe(2)
  })
})

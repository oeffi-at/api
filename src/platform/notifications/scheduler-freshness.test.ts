// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import type { SourceSnapshot } from './alert-rules.js'
import { evaluateSchedulerFreshness } from './scheduler-freshness.js'

const NOW = new Date('2026-09-27T10:00:00.000Z')
const MINUTE_MS = 60_000

function snapshot(source: string, minutesAgo: number, overrides: Partial<SourceSnapshot> = {}) {
  const at = new Date(NOW.getTime() - minutesAgo * MINUTE_MS)
  return {
    source,
    status: 'ok' as const,
    lastSuccessAt: at,
    lastAttemptAt: at,
    message: null,
    ...overrides,
  }
}

function evaluate(snapshots: SourceSnapshot[], openAlertKeys: string[] = []) {
  return evaluateSchedulerFreshness(snapshots, { now: NOW, openAlertKeys: new Set(openAlertKeys) })
}

const FRESH_FREQUENT = ['wl_traffic', 'wl_news', 'oebb', 'weather'].map((s) => snapshot(s, 3))
const FRESH_DAILY = ['static_data', 'monitor_static'].map((s) => snapshot(s, 9 * 60))

describe('evaluateSchedulerFreshness', () => {
  it('says nothing while every cronjob keeps attempting imports', () => {
    expect(evaluate([...FRESH_FREQUENT, ...FRESH_DAILY])).toEqual([])
  })

  it('tolerates a couple of missed five-minute runs', () => {
    expect(evaluate(['wl_traffic', 'wl_news'].map((s) => snapshot(s, 14)))).toEqual([])
  })

  it('reports a frequent cronjob that stopped while its sources still read "ok"', () => {
    const stopped = ['wl_traffic', 'wl_news', 'oebb', 'weather'].map((s) => snapshot(s, 40))

    const decisions = evaluate([...stopped, ...FRESH_DAILY])

    expect(decisions).toHaveLength(1)
    expect(decisions[0]).toMatchObject({ key: 'scheduler:frequent', kind: 'scheduler_stale' })
    expect(decisions[0]?.subject).toContain('läuft vermutlich nicht')
    expect(decisions[0]?.body).toContain('kein Fehler der Datenquelle')
    expect(decisions[0]?.body).toContain('wl_traffic: Status ok')
  })

  it('words it differently when the last attempts had failed, and uses a distinct signature', () => {
    const okStopped = evaluate([snapshot('wl_traffic', 40)])[0]
    const failingStopped = evaluate([
      snapshot('wl_traffic', 40, { status: 'stale', message: 'Feed konnte nicht geladen werden' }),
    ])[0]

    expect(failingStopped?.subject).toContain('kein abgeschlossener Importversuch')
    expect(failingStopped?.signature).not.toBe(okStopped?.signature)
  })

  it('gives the daily cronjob a whole day plus buffer', () => {
    expect(evaluate(['static_data', 'monitor_static'].map((s) => snapshot(s, 25 * 60)))).toEqual([])

    const decisions = evaluate(['static_data', 'monitor_static'].map((s) => snapshot(s, 27 * 60)))
    expect(decisions).toHaveLength(1)
    expect(decisions[0]?.key).toBe('scheduler:daily')
  })

  it('keeps its signature stable while the same sources stay stale', () => {
    const first = evaluate([snapshot('wl_traffic', 40)])[0]
    const later = evaluate([snapshot('wl_traffic', 90)])[0]

    expect(first?.signature).toBe(later?.signature)
  })

  it('ignores sources without a scheduling policy (monitor_realtime, migrations, unknown)', () => {
    expect(
      evaluate([
        snapshot('monitor_realtime', 24 * 60),
        snapshot('legacy_migration', 30 * 24 * 60),
        snapshot('some_future_provider', 30 * 24 * 60),
      ]),
    ).toEqual([])
  })

  it('recovers exactly once when the cronjob attempts imports again', () => {
    const decisions = evaluate(FRESH_FREQUENT, ['scheduler:frequent'])

    expect(decisions).toHaveLength(1)
    expect(decisions[0]).toMatchObject({ key: 'scheduler:frequent', kind: 'recovered' })
    expect(evaluate(FRESH_FREQUENT, [])).toEqual([])
  })

  it('does not confuse an open source alert with a scheduler recovery', () => {
    expect(evaluate(FRESH_FREQUENT, ['source:wl_traffic'])).toEqual([])
  })

  describe('a cronjob that never ran', () => {
    const since = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * MINUTE_MS)
    const evaluateExpected = (
      snapshots: SourceSnapshot[],
      monitoringMinutesAgo: number,
      extra: { openAlertKeys?: string[]; expectedSources?: string[] } = {},
    ) =>
      evaluateSchedulerFreshness(snapshots, {
        now: NOW,
        openAlertKeys: new Set(extra.openAlertKeys ?? []),
        monitoringSince: since(monitoringMinutesAgo),
        ...(extra.expectedSources ? { expectedSources: extra.expectedSources } : {}),
      })

    it('waits for the bootstrap period before reporting a source without any status row', () => {
      expect(evaluateExpected(FRESH_DAILY, 10)).toEqual([])

      const decisions = evaluateExpected(FRESH_DAILY, 20)
      expect(decisions).toHaveLength(1)
      expect(decisions[0]).toMatchObject({ key: 'scheduler:frequent', kind: 'scheduler_stale' })
      expect(decisions[0]?.subject).toContain('kein abgeschlossener Importversuch')
      expect(decisions[0]?.body).toContain('vermutlich nicht eingerichtet')
      expect(decisions[0]?.body).toContain('wl_traffic: noch nie ein abgeschlossener Importversuch')
    })

    it('treats a status row without any attempt the same way', () => {
      const neverAttempted = ['wl_traffic', 'wl_news', 'oebb', 'weather'].map((s) =>
        snapshot(s, 0, { lastAttemptAt: null, lastSuccessAt: null }),
      )
      expect(evaluateExpected([...neverAttempted, ...FRESH_DAILY], 10)).toEqual([])
      expect(evaluateExpected([...neverAttempted, ...FRESH_DAILY], 20)[0]).toMatchObject({
        key: 'scheduler:frequent',
      })
    })

    it('reports a never-started daily cronjob only after a whole day plus buffer', () => {
      expect(evaluateExpected(FRESH_FREQUENT, 25 * 60)).toEqual([])
      expect(evaluateExpected(FRESH_FREQUENT, 27 * 60)[0]).toMatchObject({ key: 'scheduler:daily' })
    })

    it('does not expect sources that are deliberately not imported', () => {
      const withoutOebb = FRESH_FREQUENT.filter((s) => s.source !== 'oebb')
      const expectedSources = ['wl_traffic', 'wl_news', 'weather', 'static_data', 'monitor_static']

      expect(evaluateExpected([...withoutOebb, ...FRESH_DAILY], 60, { expectedSources })).toEqual(
        [],
      )
    })

    it('distinguishes a never-run source from a stopped one in the signature', () => {
      const stopped = evaluateExpected(
        [snapshot('wl_traffic', 40), ...FRESH_FREQUENT.slice(1), ...FRESH_DAILY],
        60,
      )[0]
      const neverRan = evaluateExpected([...FRESH_FREQUENT.slice(1), ...FRESH_DAILY], 60)[0]

      expect(stopped?.signature).not.toBe(neverRan?.signature)
    })

    it('does not claim recovery during the bootstrap period after an API restart', () => {
      const withinBootstrap = evaluateExpected(FRESH_DAILY, 5, {
        openAlertKeys: ['scheduler:frequent'],
      })
      expect(withinBootstrap).toEqual([])

      const neverAttempted = snapshot('wl_traffic', 0, { lastAttemptAt: null, lastSuccessAt: null })
      expect(
        evaluateExpected([neverAttempted, ...FRESH_FREQUENT.slice(1), ...FRESH_DAILY], 5, {
          openAlertKeys: ['scheduler:frequent'],
        }),
      ).toEqual([])
    })

    it('recovers exactly once after the first completed attempt', () => {
      const decisions = evaluateExpected([...FRESH_FREQUENT, ...FRESH_DAILY], 60, {
        openAlertKeys: ['scheduler:frequent'],
      })

      expect(decisions).toEqual([expect.objectContaining({ kind: 'recovered' })])
      expect(evaluateExpected([...FRESH_FREQUENT, ...FRESH_DAILY], 60)).toEqual([])
    })
  })
})

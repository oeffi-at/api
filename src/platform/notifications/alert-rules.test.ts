// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { evaluateSourceAlerts } from './alert-rules.js'
import type { SourceSnapshot } from './alert-rules.js'

const NOW = new Date('2026-09-06T13:35:00.000Z')

function snapshot(overrides: Partial<SourceSnapshot> = {}): SourceSnapshot {
  return {
    source: 'wl_traffic',
    status: 'ok',
    lastSuccessAt: new Date('2026-09-06T13:30:00.000Z'),
    lastAttemptAt: new Date('2026-09-06T13:35:00.000Z'),
    message: null,
    ...overrides,
  }
}

function evaluate(snapshots: SourceSnapshot[], openAlertKeys: string[] = []) {
  return evaluateSourceAlerts(snapshots, { now: NOW, openAlertKeys: new Set(openAlertKeys) })
}

describe('evaluateSourceAlerts', () => {
  it('says nothing about a healthy source', () => {
    expect(evaluate([snapshot()])).toEqual([])
  })

  // Die Kernvorgabe: nicht bei jedem Fehler, erst wenn auch die
  // Wiederholung scheitert.
  describe('the "only after the retry also failed" rule', () => {
    it('stays silent on a single failed five-minute cycle', () => {
      const justFailedOnce = snapshot({
        status: 'stale',
        lastSuccessAt: new Date('2026-09-06T13:30:00.000Z'), // 5 Minuten her
        message: 'Feed konnte nicht geladen werden',
      })

      expect(evaluate([justFailedOnce])).toEqual([])
    })

    it('reports once the source has missed two cycles', () => {
      const failingLonger = snapshot({
        status: 'stale',
        lastSuccessAt: new Date('2026-09-06T13:23:00.000Z'), // 12 Minuten her
        message: 'Feed konnte nicht geladen werden',
      })

      const [decision] = evaluate([failingLonger])
      expect(decision?.kind).toBe('source_failing')
      expect(decision?.key).toBe('source:wl_traffic')
      expect(decision?.subject).toContain('wl_traffic')
      expect(decision?.body).toContain('Feed konnte nicht geladen werden')
    })

    it('gives a daily source a whole day before reporting', () => {
      const missedOneRun = snapshot({
        source: 'static_data',
        status: 'stale',
        lastSuccessAt: new Date('2026-09-05T15:00:00.000Z'), // ~22 Stunden
        message: 'Feed-Validierung fehlgeschlagen',
      })

      expect(evaluate([missedOneRun])).toEqual([])

      const missedTwoRuns = snapshot({
        ...missedOneRun,
        lastSuccessAt: new Date('2026-09-04T15:00:00.000Z'),
      })
      expect(evaluate([missedTwoRuns])).toHaveLength(1)
    })

    it('reports a source that has never succeeded at all', () => {
      // Es gibt keinen letzten Erfolg, dessen Alter man abwarten koennte.
      const neverWorked = snapshot({ status: 'error', lastSuccessAt: null })

      expect(evaluate([neverWorked])[0]?.kind).toBe('source_failing')
    })

    it('waits the cautious daily interval for an unknown future source', () => {
      const unknown = snapshot({
        source: 'some_future_provider',
        status: 'error',
        lastSuccessAt: new Date('2026-09-06T13:00:00.000Z'),
      })

      expect(evaluate([unknown])).toEqual([])
    })
  })

  describe('deletion guard', () => {
    // Genau der Fall aus dem gemeldeten /v1/context: static_data stand seit
    // dem 2026-08-30 auf stale, sichtbar nur im message-Feld.
    const blocked = snapshot({
      source: 'static_data',
      status: 'stale',
      lastSuccessAt: new Date('2026-09-06T13:30:00.000Z'),
      message:
        'Massenloeschung uebersprungen: zu viele Haltestellen fehlten im neuen Datensatz, wirkt wie ein unvollstaendiger Feed.',
    })

    it('reports immediately, without waiting out the grace period', () => {
      const [decision] = evaluate([blocked])

      expect(decision?.kind).toBe('deletion_guard')
      expect(decision?.subject).toContain('Deletion Guard')
      expect(decision?.body).toContain('zu viele Haltestellen')
    })

    it('is recognised for every job that can trigger it', () => {
      const disruptionsGuard = snapshot({
        status: 'stale',
        // Past the frequent grace period — see the debounce tests below.
        lastSuccessAt: new Date('2026-09-06T13:20:00.000Z'),
        message:
          'Massenloeschung uebersprungen: 831 von 877 aktiven Stoerungen (95%) waeren beendet worden, wirkt wie ein unvollstaendiger Feed.',
      })

      expect(evaluate([disruptionsGuard])[0]?.kind).toBe('deletion_guard')
    })

    it('still reports a blocked daily monitor_static import immediately', () => {
      const monitorGuard = snapshot({
        source: 'monitor_static',
        status: 'stale',
        lastSuccessAt: new Date('2026-09-06T13:30:00.000Z'),
        message:
          'Massenloeschung uebersprungen: zu viele Haltestellen/Steige fehlten im neuen Datensatz, wirkt wie ein unvollstaendiger Feed.',
      })

      expect(evaluate([monitorGuard])[0]?.kind).toBe('deletion_guard')
    })

    it('reports a blocked guard of an unknown future source immediately (cautious default)', () => {
      const unknownGuard = snapshot({
        source: 'some_future_provider',
        status: 'stale',
        lastSuccessAt: new Date('2026-09-06T13:30:00.000Z'),
        message: 'Massenloeschung uebersprungen: irgendwas',
      })

      expect(evaluate([unknownGuard])[0]?.kind).toBe('deletion_guard')
    })

    it('keeps the signature stable while the numbers change from run to run', () => {
      const base = snapshot({ source: 'static_data', status: 'stale' })
      const first = evaluate([
        { ...base, message: 'Massenloeschung uebersprungen: 5321 von 10407 aktiven Haltestellen' },
      ])[0]
      const second = evaluate([
        { ...base, message: 'Massenloeschung uebersprungen: 5322 von 10408 aktiven Haltestellen' },
      ])[0]

      expect(first?.signature).toBe(second?.signature)
    })
  })

  // Seen in practice: wl_traffic's feed drops many disruptions exactly at
  // 00:00 Europe/Vienna and is complete again five minutes later. The guard protected the data correctly; the
  // mail and its recovery mail were noise.
  describe('deletion guard of a short-cadence live source (midnight flap)', () => {
    const midnightMessage =
      'Massenloeschung uebersprungen: 31 von 42 noch zu bestaetigenden Stoerungen (74%) fehlten unerwartet im Feed (vorher aktiv: 42, regulaer abgelaufen: 0, ersetzt: 0), wirkt wie ein unvollstaendiger Feed.'
    const lastSuccessAt = new Date('2026-09-26T21:55:02.000Z')

    function at(now: string, overrides: Partial<SourceSnapshot>, openAlertKeys: string[] = []) {
      return evaluateSourceAlerts(
        [
          snapshot({
            source: 'wl_traffic',
            lastSuccessAt,
            lastAttemptAt: new Date(now),
            ...overrides,
          }),
        ],
        { now: new Date(now), openAlertKeys: new Set(openAlertKeys) },
      )
    }

    it('stays silent on a single blocked run', () => {
      expect(at('2026-09-26T22:00:02.000Z', { status: 'stale', message: midnightMessage })).toEqual(
        [],
      )
    })

    it('sends no recovery after that single blocked run, since nothing was reported', () => {
      expect(
        at('2026-09-26T22:05:02.000Z', {
          status: 'ok',
          message: null,
          lastSuccessAt: new Date('2026-09-26T22:05:02.000Z'),
        }),
      ).toEqual([])
    })

    it('reports once the guard persists past the grace period, then recovers exactly once', () => {
      // Grace for frequent sources is 10 min after the last success.
      expect(at('2026-09-26T22:05:02.000Z', { status: 'stale', message: midnightMessage })).toEqual(
        [],
      )

      const persisting = [
        at('2026-09-26T22:10:03.000Z', { status: 'stale', message: midnightMessage }),
        at('2026-09-26T22:15:02.000Z', {
          status: 'stale',
          message: midnightMessage.replace('31 von 42', '30 von 41'),
        }),
      ]
      for (const decisions of persisting) {
        expect(decisions).toHaveLength(1)
        expect(decisions[0]?.kind).toBe('deletion_guard')
        expect(decisions[0]?.key).toBe('source:wl_traffic')
        expect(decisions[0]?.subject).toContain('wiederholt')
      }
      // Changing numbers must not bypass the cooldown with a new signature.
      expect(persisting[0]?.[0]?.signature).toBe(persisting[1]?.[0]?.signature)

      const recovered = at(
        '2026-09-26T22:20:02.000Z',
        {
          status: 'ok',
          message: null,
          lastSuccessAt: new Date('2026-09-26T22:20:02.000Z'),
        },
        ['source:wl_traffic'],
      )
      expect(recovered).toHaveLength(1)
      expect(recovered[0]?.kind).toBe('recovered')
    })

    it('names the figures the guard decided on in the mail body', () => {
      const [decision] = at('2026-09-26T22:10:03.000Z', {
        status: 'stale',
        message: midnightMessage,
      })

      expect(decision?.body).toContain('Vorher aktive, noch zu bestaetigende Meldungen: 42')
      expect(decision?.body).toContain('Davon im neuen Feed unerwartet fehlend: 31')
      expect(decision?.body).toContain('Bereits regulaer abgelaufen: 0')
      expect(decision?.body).toContain('Quote: 74 %')
      expect(decision?.body).toContain('Letzter Erfolg: 2026-09-26T21:55:02.000Z')
    })

    it('breaks the figures down when regular expiries were excluded from the guard', () => {
      const [decision] = at('2026-09-26T22:10:03.000Z', {
        status: 'stale',
        message:
          'Massenloeschung uebersprungen: 13 von 17 noch zu bestaetigenden Stoerungen (76%) fehlten unerwartet im Feed (vorher aktiv: 42, regulaer abgelaufen: 25, ersetzt: 0), wirkt wie ein unvollstaendiger Feed.',
      })

      expect(decision?.body).toContain('Vorher aktiv: 42')
      expect(decision?.body).toContain('Regulaer abgelaufen: 25')
      expect(decision?.body).toContain('Noch zu bestaetigende Meldungen: 17')
      expect(decision?.body).toContain('Unerwartet fehlend: 13')
    })

    it('applies the same debounce to the other short-cadence sources', () => {
      for (const source of ['wl_news', 'oebb']) {
        expect(
          at('2026-09-26T22:00:02.000Z', { source, status: 'stale', message: midnightMessage }),
        ).toEqual([])
      }
    })

    it('reports immediately when the source has never succeeded at all', () => {
      const [decision] = at('2026-09-26T22:00:02.000Z', {
        status: 'stale',
        lastSuccessAt: null,
        message: midnightMessage,
      })

      expect(decision?.kind).toBe('deletion_guard')
    })
  })

  describe('recovery', () => {
    it('reports a recovery only when something was actually reported before', () => {
      expect(evaluate([snapshot()], ['source:wl_traffic'])[0]?.kind).toBe('recovered')
      expect(evaluate([snapshot()], [])).toEqual([])
    })

    it('does not confuse an unrelated open alert for a recovery', () => {
      expect(evaluate([snapshot()], ['source:oebb'])).toEqual([])
    })
  })

  describe('signatures', () => {
    it('changes when the reason changes, so a new problem is not hidden behind the cooldown', () => {
      const base = snapshot({ status: 'stale', lastSuccessAt: null })
      const first = evaluate([{ ...base, message: 'Feed konnte nicht geladen werden' }])[0]
      const second = evaluate([
        { ...base, message: 'Feed-Validierung fehlgeschlagen: 12 Fehler' },
      ])[0]

      expect(first?.signature).not.toBe(second?.signature)
    })

    it('stays the same while the same problem persists', () => {
      const base = snapshot({ status: 'stale', lastSuccessAt: null, message: 'gleich' })

      expect(evaluate([base])[0]?.signature).toBe(evaluate([base])[0]?.signature)
    })
  })

  it('judges every source on its own', () => {
    const decisions = evaluate([
      snapshot({ source: 'wl_traffic', status: 'ok' }),
      snapshot({ source: 'wl_news', status: 'error', lastSuccessAt: null }),
      snapshot({
        source: 'oebb',
        status: 'stale',
        lastSuccessAt: new Date('2026-09-06T13:32:00.000Z'),
      }),
    ])

    expect(decisions.map((d) => d.source)).toEqual(['wl_news'])
  })
})

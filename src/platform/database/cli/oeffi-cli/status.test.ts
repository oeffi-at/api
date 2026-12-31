// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { envFileCandidates, loadMaintenanceEnv } from './env-file.js'
import { ago, formatStatus, warnings } from './status.js'
import type { StatusSnapshot } from './status.js'

const NOW = new Date('2026-12-05T08:00:00Z')
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000)

function snapshot(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    now: NOW,
    appVersion: '2.9.0',
    envFile: '/srv/config/.env',
    redisConfigured: true,
    sources: [
      { source: 'wiener-linien', status: 'ok', lastSuccessAt: minutesAgo(3), message: null },
      { source: 'oebb', status: 'stale', lastSuccessAt: minutesAgo(200), message: 'HTTP 503' },
    ],
    lastRuns: [
      {
        source: 'wiener-linien',
        status: 'success',
        startedAt: minutesAgo(3),
        finishedAt: minutesAgo(2),
        created: 2,
        changed: 5,
        validationErrors: 0,
        technicalErrors: 0,
      },
    ],
    activeByProvider: [
      { providerId: 'oebb', count: 4 },
      { providerId: 'wiener-linien', count: 105 },
    ],
    activeEditorialNotices: 1,
    campaignTitles: 2,
    ...overrides,
  }
}

describe('oeffi-cli Status', () => {
  it('ago: Minuten, Stunden, Tage', () => {
    expect(ago(minutesAgo(4), NOW)).toBe('vor 4 min')
    expect(ago(minutesAgo(180), NOW)).toBe('vor 3 h')
    expect(ago(minutesAgo(60 * 72), NOW)).toBe('vor 3 Tagen')
  })

  it('meldet Quellen, die nicht ok sind, Läufe mit Fehlern und hängende Läufe', () => {
    const s = snapshot({
      lastRuns: [
        { ...snapshot().lastRuns[0]!, source: 'wl-news', status: 'error', technicalErrors: 1 },
        {
          ...snapshot().lastRuns[0]!,
          source: 'wl-monitor',
          status: 'running',
          startedAt: minutesAgo(45),
          finishedAt: null,
        },
        { ...snapshot().lastRuns[0]!, source: 'wiener-linien' },
      ],
    })
    expect(warnings(s)).toEqual([
      'oebb: stale (HTTP 503)',
      'wl-news: letzter Lauf error, 1 technische Fehler',
      'wl-monitor: Lauf seit 45 min nicht beendet',
    ])
  })

  it('formatiert Kopf, Quellen, aktive Störungen und Warnungen', () => {
    const text = formatStatus(snapshot())
    expect(text).toContain('API 2.9.0')
    expect(text).toContain('Konfiguration: /srv/config/.env · Redis: ja')
    expect(text).toMatch(
      /wiener-linien\s+ok\s+· erfolgreich vor 3 min · letzter Lauf vor 3 min: success, \+2 neu, 5 geändert/,
    )
    expect(text).toContain('Aktive Störungen: oebb 4, wiener-linien 105')
    expect(text).toContain('Warnungen (1):')
  })

  it('ohne Warnungen sagt es das', () => {
    const text = formatStatus(snapshot({ sources: [] }))
    expect(text).toContain('Keine Warnungen.')
  })
})

describe('oeffi-cli .env', () => {
  it('sucht zuerst ../config/.env, dann .env', () => {
    expect(envFileCandidates('/srv/app')).toEqual(['/srv/config/.env', '/srv/app/.env'])
  })

  it('lädt die erste vorhandene Datei, sonst keine', () => {
    const loaded: string[] = []
    expect(
      loadMaintenanceEnv(
        '/srv/app',
        (f) => f === '/srv/app/.env',
        (f) => loaded.push(f),
      ),
    ).toBe('/srv/app/.env')
    expect(loaded).toEqual(['/srv/app/.env'])
    expect(
      loadMaintenanceEnv(
        '/srv/app',
        () => false,
        () => loaded.push('x'),
      ),
    ).toBeNull()
    expect(loaded).toHaveLength(1)
  })
})

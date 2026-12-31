// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import path from 'node:path'
import { promises as fs } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { sql } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import pino from 'pino'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Kysely } from 'kysely'

import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { loadMailConfig } from '../../src/platform/notifications/mail-config.js'
import { createNotifier } from '../../src/platform/notifications/notifier.js'
import {
  claimNotification,
  listOpenAlertKeys,
  releaseNotification,
} from '../../src/platform/notifications/notification-state-repository.js'
import type { MailMessage, MailTransport } from '../../src/platform/notifications/mail-transport.js'
import type { SourceSnapshot } from '../../src/platform/notifications/alert-rules.js'
import { loadTestConfig } from './helpers/test-config.js'

/**
 * Betriebs-Benachrichtigungen (ADR-0022) gegen ein echtes Postgres —
 * insbesondere der prozessübergreifende Cooldown, der als reine
 * SQL-Anweisung formuliert ist und deshalb nur hier prüfbar ist.
 *
 * Der Mailversand selbst ist ein Doppel: es wird nie eine Mail verschickt,
 * nur festgehalten, welche verschickt worden wäre.
 */
class RecordingTransport implements MailTransport {
  readonly sent: MailMessage[] = []
  async send(message: MailMessage): Promise<void> {
    this.sent.push(message)
  }
}

class FailingTransport implements MailTransport {
  async send(): Promise<void> {
    throw new Error('smtp unreachable')
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const migrationFolder = path.join(
  __dirname,
  '..',
  '..',
  'src',
  'platform',
  'database',
  'migrations',
)
const logger = pino({ level: 'silent' })
const config = loadTestConfig()

const MAIL_ENV = {
  NOTIFY_TRANSPORT: 'smtp',
  NOTIFY_MAIL_FROM: 'alerts@example.at',
  NOTIFY_MAIL_TO: 'ops@example.at',
  NOTIFY_MIN_INTERVAL_MINUTES: '360',
  SMTP_HOST: 'smtp.example.at',
  SMTP_USER: 'user',
  SMTP_PASSWORD: 'secret',
}

const NOW = new Date('2026-09-06T13:35:00.000Z')

let db: Kysely<DB>

function notifierWith(transport: MailTransport) {
  const mailConfig = loadMailConfig(MAIL_ENV)
  if (!mailConfig) throw new Error('fixture is misconfigured')
  return createNotifier({ db, logger, config: mailConfig, transport })
}

function failingSource(overrides: Partial<SourceSnapshot> = {}): SourceSnapshot {
  return {
    source: 'wl_traffic',
    status: 'stale',
    // Deutlich älter als zwei Fünf-Minuten-Zyklen.
    lastSuccessAt: new Date('2026-09-06T12:00:00.000Z'),
    lastAttemptAt: NOW,
    message: 'Feed konnte nicht geladen werden',
    ...overrides,
  }
}

beforeAll(async () => {
  db = createDb(config, { max: 3 })
  const migrator = new Migrator({
    db,
    provider: new FileMigrationProvider({ fs, path, migrationFolder }),
  })
  const { error } = await migrator.migrateToLatest()
  if (error) throw error
}, 60_000)

afterAll(async () => {
  await closeDb(db)
})

beforeEach(async () => {
  await sql`TRUNCATE TABLE notification_state`.execute(db)
})

describe('notification cooldown', () => {
  it('lets the first report through and suppresses an immediate repeat', async () => {
    const params = { key: 'source:wl_traffic', signature: 'stale:x', minIntervalMs: 3_600_000 }

    expect(await claimNotification(db, params)).toBe(true)
    expect(await claimNotification(db, params)).toBe(false)
  })

  it('lets a changed reason through immediately, so a new problem is not hidden', async () => {
    await claimNotification(db, {
      key: 'source:wl_traffic',
      signature: 'stale:feed nicht ladbar',
      minIntervalMs: 3_600_000,
    })

    expect(
      await claimNotification(db, {
        key: 'source:wl_traffic',
        signature: 'stale:deletion guard',
        minIntervalMs: 3_600_000,
      }),
    ).toBe(true)
  })

  it('lets the same reason through again once the interval has passed', async () => {
    const params = { key: 'source:wl_traffic', signature: 'stale:x', minIntervalMs: 3_600_000 }
    await claimNotification(db, { ...params, now: new Date('2026-09-06T10:00:00.000Z') })

    expect(
      await claimNotification(db, { ...params, now: new Date('2026-09-06T13:00:00.000Z') }),
    ).toBe(true)
  })

  it('keeps sources apart', async () => {
    await claimNotification(db, { key: 'source:a', signature: 's', minIntervalMs: 3_600_000 })

    expect(
      await claimNotification(db, { key: 'source:b', signature: 's', minIntervalMs: 3_600_000 }),
    ).toBe(true)
  })

  it('reports an open alert exactly once as released', async () => {
    await claimNotification(db, { key: 'source:a', signature: 's', minIntervalMs: 3_600_000 })

    expect(await releaseNotification(db, 'source:a')).toBe(true)
    expect(await releaseNotification(db, 'source:a')).toBe(false)
    expect(await listOpenAlertKeys(db)).toEqual(new Set())
  })
})

describe('notifier end to end', () => {
  it('sends nothing at all when no transport is configured', async () => {
    const notifier = createNotifier({ db, logger, config: null })

    expect(notifier.enabled).toBe(false)
    await notifier.reportSourceHealth([failingSource()], NOW)
    expect(await listOpenAlertKeys(db)).toEqual(new Set())
  })

  it('stays silent on a single failed cycle and reports once the retry failed too', async () => {
    const transport = new RecordingTransport()
    const notifier = notifierWith(transport)

    // Vor fünf Minuten war noch alles gut — ein einzelner Aussetzer.
    await notifier.reportSourceHealth(
      [failingSource({ lastSuccessAt: new Date('2026-09-06T13:30:00.000Z') })],
      NOW,
    )
    expect(transport.sent).toHaveLength(0)

    await notifier.reportSourceHealth([failingSource()], NOW)
    expect(transport.sent).toHaveLength(1)
    expect(transport.sent[0]?.subject).toContain('wl_traffic')
  })

  it('does not repeat the same alert on the next cron run', async () => {
    const transport = new RecordingTransport()
    const notifier = notifierWith(transport)

    await notifier.reportSourceHealth([failingSource()], NOW)
    await notifier.reportSourceHealth([failingSource()], new Date('2026-09-06T13:40:00.000Z'))

    expect(transport.sent).toHaveLength(1)
  })

  it('sends exactly one all-clear once the source recovers, then goes quiet', async () => {
    const transport = new RecordingTransport()
    const notifier = notifierWith(transport)
    const healthy: SourceSnapshot = { ...failingSource(), status: 'ok', lastSuccessAt: NOW }

    await notifier.reportSourceHealth([failingSource()], NOW)
    await notifier.reportSourceHealth([healthy], NOW)
    await notifier.reportSourceHealth([healthy], NOW)

    expect(transport.sent.map((m) => m.subject)).toEqual([
      expect.stringContaining('liefert nicht'),
      expect.stringContaining('liefert wieder'),
    ])
  })

  it('reports a blocked deletion guard right away', async () => {
    const transport = new RecordingTransport()

    await notifierWith(transport).reportSourceHealth(
      [
        failingSource({
          source: 'static_data',
          lastSuccessAt: NOW,
          message:
            'Massenloeschung uebersprungen: zu viele Haltestellen fehlten im neuen Datensatz, wirkt wie ein unvollstaendiger Feed.',
        }),
      ],
      NOW,
    )

    expect(transport.sent[0]?.subject).toContain('Deletion Guard')
  })

  // Einmaliger Guard-Treffer um Mitternacht, fünf Minuten später läuft
  // alles wieder — weder Alarm noch Entwarnung.
  it('sends neither an alert nor an all-clear for a single midnight guard block of a live source', async () => {
    const transport = new RecordingTransport()
    const notifier = notifierWith(transport)
    const guardMessage =
      'Massenloeschung uebersprungen: 31 von 42 noch zu bestaetigenden Stoerungen (74%) fehlten unerwartet im Feed (vorher aktiv: 42, regulaer abgelaufen: 0, ersetzt: 0), wirkt wie ein unvollstaendiger Feed.'

    await notifier.reportSourceHealth(
      [
        failingSource({
          lastSuccessAt: new Date('2026-09-26T21:55:02.000Z'),
          lastAttemptAt: new Date('2026-09-26T22:00:02.000Z'),
          message: guardMessage,
        }),
      ],
      new Date('2026-09-26T22:00:02.000Z'),
    )
    await notifier.reportSourceHealth(
      [
        {
          ...failingSource(),
          status: 'ok',
          message: null,
          lastSuccessAt: new Date('2026-09-26T22:05:02.000Z'),
          lastAttemptAt: new Date('2026-09-26T22:05:02.000Z'),
        },
      ],
      new Date('2026-09-26T22:05:02.000Z'),
    )

    expect(transport.sent).toHaveLength(0)
    expect(await listOpenAlertKeys(db)).toEqual(new Set())
  })

  it('reports a stopped cronjob once and its return once, through the same cooldown', async () => {
    const transport = new RecordingTransport()
    const notifier = notifierWith(transport)
    const lastAttemptAt = new Date('2026-09-06T12:00:00.000Z')
    const stale: SourceSnapshot = {
      ...failingSource(),
      status: 'ok',
      message: null,
      lastSuccessAt: lastAttemptAt,
      lastAttemptAt,
    }

    await notifier.reportSchedulerHealth([stale], NOW)
    await notifier.reportSchedulerHealth([stale], new Date('2026-09-06T13:40:00.000Z'))
    await notifier.reportSchedulerHealth(
      [{ ...stale, lastAttemptAt: NOW, lastSuccessAt: NOW }],
      NOW,
    )

    expect(transport.sent.map((m) => m.subject)).toEqual([
      expect.stringContaining('läuft vermutlich nicht'),
      expect.stringContaining('läuft wieder'),
    ])
  })

  // Die zentrale Zusage: eine kaputte Alarmierung darf nie den Vorgang
  // beschaedigen, ueber den sie berichtet.
  it('never throws when the mail server is unreachable', async () => {
    await expect(
      notifierWith(new FailingTransport()).reportSourceHealth([failingSource()], NOW),
    ).resolves.toBeUndefined()
  })
})

// Ein fehlgeschlagener Versand darf nicht als "verschickt" gelten — sonst
// unterdrueckt eine nie angekommene Meldung sich selbst fuer die volle
// Cooldown-Dauer, und eine Entwarnung waere fuer immer verloren.
describe('rollback when delivery fails', () => {
  it('leaves no state behind for an undelivered alert, so the next run retries', async () => {
    await notifierWith(new FailingTransport()).reportSourceHealth([failingSource()], NOW)

    expect(await listOpenAlertKeys(db)).toEqual(new Set())

    // Derselbe Zustand direkt danach, jetzt mit funktionierendem Versand:
    // die Meldung muss durchkommen, nicht am Cooldown haengen bleiben.
    const transport = new RecordingTransport()
    await notifierWith(transport).reportSourceHealth([failingSource()], NOW)

    expect(transport.sent).toHaveLength(1)
  })

  it('keeps the alert open when the all-clear could not be delivered', async () => {
    const healthy: SourceSnapshot = { ...failingSource(), status: 'ok', lastSuccessAt: NOW }

    await notifierWith(new RecordingTransport()).reportSourceHealth([failingSource()], NOW)
    await notifierWith(new FailingTransport()).reportSourceHealth([healthy], NOW)

    // Die offene Meldung ist wiederhergestellt …
    expect(await listOpenAlertKeys(db)).toEqual(new Set(['source:wl_traffic']))

    // … und die Entwarnung wird beim naechsten Lauf erneut versucht.
    const transport = new RecordingTransport()
    await notifierWith(transport).reportSourceHealth([healthy], NOW)

    expect(transport.sent).toHaveLength(1)
    expect(transport.sent[0]?.subject).toContain('liefert wieder')
  })

  it('does not burn the cooldown of a single incident that failed to send', async () => {
    const incident = {
      key: 'unhandled:abc123',
      subject: '[öffi.at] Unerwarteter Serverfehler (/v1/map)',
      body: 'Route: /v1/map',
      signature: 'abc123',
    }

    await notifierWith(new FailingTransport()).report(incident)
    expect(await listOpenAlertKeys(db)).toEqual(new Set())

    const transport = new RecordingTransport()
    await notifierWith(transport).report(incident)

    expect(transport.sent).toHaveLength(1)
  })
})

// Der Watchdog meldet den Ausfall der Datenbank — der Weg dorthin darf
// deshalb nicht selbst durch die Datenbank fuehren.
describe('reportWithoutCooldown', () => {
  it('sends without touching notification_state at all', async () => {
    const transport = new RecordingTransport()

    const sent = await notifierWith(transport).reportWithoutCooldown({
      subject: '[öffi.at] Datenbank nicht erreichbar',
      body: 'Der API-Prozess erreicht die Datenbank nicht mehr.',
    })

    expect(sent).toBe(true)
    expect(transport.sent).toHaveLength(1)
    expect(await listOpenAlertKeys(db)).toEqual(new Set())
  })

  it('repeats on every call — the caller owns the deduplication', async () => {
    const transport = new RecordingTransport()
    const notifier = notifierWith(transport)
    const incident = { subject: 's', body: 'b' }

    await notifier.reportWithoutCooldown(incident)
    await notifier.reportWithoutCooldown(incident)

    expect(transport.sent).toHaveLength(2)
  })

  // Wirft nicht, meldet aber `false` — damit ein Aufrufer (error-handler.ts)
  // sein Entprell-Fenster wieder freigeben kann.
  it('does not throw but reports false when the mail server is unreachable', async () => {
    await expect(
      notifierWith(new FailingTransport()).reportWithoutCooldown({ subject: 's', body: 'b' }),
    ).resolves.toBe(false)
  })
})

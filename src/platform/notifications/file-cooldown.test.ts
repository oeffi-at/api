// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { isCooldownExpired, recordCooldown } from './file-cooldown.js'

const HOUR_MS = 60 * 60 * 1000

let dir: string
let marker: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'oeffi-cooldown-'))
  marker = path.join(dir, 'nested', 'notify-database-unreachable')
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('isCooldownExpired', () => {
  it('lets the first report through when no marker exists yet', async () => {
    expect(await isCooldownExpired(marker, HOUR_MS)).toBe(true)
  })

  it('suppresses a repeat within the interval', async () => {
    await recordCooldown(marker, new Date('2026-09-06T13:00:00.000Z'))

    expect(await isCooldownExpired(marker, HOUR_MS, new Date('2026-09-06T13:30:00.000Z'))).toBe(
      false,
    )
  })

  it('lets it through again once the interval has passed', async () => {
    await recordCooldown(marker, new Date('2026-09-06T13:00:00.000Z'))

    expect(await isCooldownExpired(marker, HOUR_MS, new Date('2026-09-06T14:30:00.000Z'))).toBe(
      true,
    )
  })

  // Im Zweifel melden: eine Mail zu viel ist besser als eine verschwiegene
  // Stoerung.
  it('reports rather than suppresses when the marker is unreadable', async () => {
    await recordCooldown(marker, new Date('2026-09-06T13:00:00.000Z'))
    await writeFile(marker, 'not a timestamp', 'utf8')

    expect(await isCooldownExpired(marker, HOUR_MS, new Date('2026-09-06T13:01:00.000Z'))).toBe(
      true,
    )
  })

  // Der eigentliche Grund fuer die Aufteilung in zwei Funktionen: pruefen
  // darf nichts vermerken, sonst unterdrueckt ein fehlgeschlagener Versand
  // die Meldung fuer das volle Intervall.
  it('does not write anything — checking alone never starts a cooldown', async () => {
    expect(await isCooldownExpired(marker, HOUR_MS)).toBe(true)
    expect(await isCooldownExpired(marker, HOUR_MS)).toBe(true)
    await expect(readFile(marker, 'utf8')).rejects.toThrow()
  })
})

describe('recordCooldown', () => {
  it('creates the directory it needs and stores the timestamp', async () => {
    const now = new Date('2026-09-06T13:00:00.000Z')
    await recordCooldown(marker, now)

    expect((await readFile(marker, 'utf8')).trim()).toBe(now.toISOString())
  })

  it('stays silent when the marker cannot be written at all', async () => {
    // Ein Pfad, unter dem sich kein Verzeichnis anlegen laesst (eine Datei
    // im Weg) — der Versand darf daran nicht scheitern.
    const blocker = path.join(dir, 'blocker')
    await writeFile(blocker, 'x', 'utf8')

    await expect(recordCooldown(path.join(blocker, 'marker'))).resolves.toBeUndefined()
  })
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { sql } from 'kysely'
import type { Kysely } from 'kysely'
import { FileMigrationProvider, Migrator } from 'kysely/migration'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
  createEditorialNotice,
  deleteEditorialNotice,
  getEditorialNotice,
  listActiveEditorialNotices,
  listAllEditorialNotices,
  updateEditorialNotice,
} from '../../src/modules/editorial-notices/editorial-notices-repository.js'
import type { NewEditorialNotice } from '../../src/modules/editorial-notices/editorial-notices-repository.js'
import { closeDb, createDb } from '../../src/platform/database/db.js'
import type { DB } from '../../src/platform/database/types.js'
import { loadTestConfig } from './helpers/test-config.js'

/**
 * The editorial-notice write side used by the maintenance CLIs
 * (editorial-notices.ts, oeffi-cli.ts — issue #40).
 */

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

const config = loadTestConfig()
let db: Kysely<DB>

const NOW = new Date('2026-09-27T10:00:00Z')

function draft(overrides: Partial<NewEditorialNotice> = {}): NewEditorialNotice {
  return {
    scopeType: 'line',
    scopeId: 'U1',
    title: 'Hinweis',
    text: 'Ersatzverkehr',
    textHtml: '<b>Ersatzverkehr</b>',
    validFrom: null,
    validUntil: null,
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
  if (error) {
    throw error
  }
})

afterAll(async () => {
  await closeDb(db)
})

beforeEach(async () => {
  await sql`TRUNCATE TABLE editorial_notices RESTART IDENTITY`.execute(db)
})

describe('editorial notices repository', () => {
  it('creates a notice and reads it back', async () => {
    const id = await createEditorialNotice(db, draft())

    expect(await getEditorialNotice(db, id)).toMatchObject({
      id,
      scopeType: 'line',
      scopeId: 'U1',
      title: 'Hinweis',
      textHtml: '<b>Ersatzverkehr</b>',
      enabled: true,
    })
  })

  it('lists every notice, newest first, including disabled and expired ones', async () => {
    const first = await createEditorialNotice(
      db,
      draft({ validUntil: new Date('2026-01-01T00:00:00Z') }),
    )
    const second = await createEditorialNotice(db, draft())
    await updateEditorialNotice(db, second, { enabled: false })

    expect((await listAllEditorialNotices(db)).map((n) => n.id)).toEqual([second, first])
    expect(await listActiveEditorialNotices(db, {}, NOW)).toEqual([])
  })

  it('changes only the patched fields and can clear nullable ones', async () => {
    const id = await createEditorialNotice(
      db,
      draft({ validFrom: new Date('2026-09-28T04:00:00Z') }),
    )

    expect(await updateEditorialNotice(db, id, { title: null, validFrom: null })).toBe(true)

    const notice = await getEditorialNotice(db, id)
    expect(notice).toMatchObject({ title: null, validFrom: null, text: 'Ersatzverkehr' })
    expect(
      await listActiveEditorialNotices(db, { scopeType: 'line', scopeId: 'U1' }, NOW),
    ).toHaveLength(1)
  })

  it('reports a missing notice instead of silently doing nothing', async () => {
    expect(await updateEditorialNotice(db, 999, { enabled: false })).toBe(false)
    expect(await deleteEditorialNotice(db, 999)).toBe(false)
  })

  it('deletes a notice for good', async () => {
    const id = await createEditorialNotice(db, draft())

    expect(await deleteEditorialNotice(db, id)).toBe(true)
    expect(await getEditorialNotice(db, id)).toBeNull()
  })

  it('still rejects what the table constraints forbid', async () => {
    await expect(createEditorialNotice(db, draft({ scopeType: 'global' }))).rejects.toThrow()
    await expect(
      createEditorialNotice(
        db,
        draft({
          validFrom: new Date('2026-10-02T00:00:00Z'),
          validUntil: new Date('2026-10-01T00:00:00Z'),
        }),
      ),
    ).rejects.toThrow()
  })
})

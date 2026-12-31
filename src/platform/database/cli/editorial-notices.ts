// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import {
  assertEditorialNoticeValidityWindow,
  normalizeEditorialNoticeContent,
  normalizeEditorialNoticeText,
  normalizeEditorialNoticeTitle,
} from '../../../modules/editorial-notices/editorial-notice.js'
import {
  createEditorialNotice,
  getEditorialNotice,
  updateEditorialNotice,
} from '../../../modules/editorial-notices/editorial-notices-repository.js'
import { loadConfig } from '../../config/env.js'
import type { EditorialNoticeScope } from '../types.js'
import { createLogger } from '../../logging/logger.js'
import { closeDb, createDb } from '../db.js'
import { buildConfirmedArgs, shouldPromptInteractively } from './interactive-cli.js'

function flag(argv: string[], name: string): string | null {
  const index = argv.indexOf(name)
  const value = index === -1 ? undefined : argv[index + 1]
  return !value || value.startsWith('--') ? null : value
}

function requiredFlag(argv: string[], name: string): string {
  const value = flag(argv, name)
  if (!value) throw new Error(`${name} is required`)
  return value
}

function parseDate(value: string | null, name: string): Date | null {
  if (value === null) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) throw new Error(`${name} must be a valid date/time`)
  return date
}

function parseScope(argv: string[]): { scopeType: EditorialNoticeScope; scopeId: string | null } {
  const scopeType = requiredFlag(argv, '--scope')
  if (!['global', 'line', 'station', 'disruption'].includes(scopeType)) {
    throw new Error('--scope must be global, line, station, or disruption')
  }
  const scopeId = flag(argv, '--scope-id')
  if ((scopeType === 'global') === (scopeId !== null)) {
    throw new Error('global notices must omit --scope-id; all other scopes require it')
  }
  return { scopeType: scopeType as EditorialNoticeScope, scopeId }
}

async function interactiveArgs(): Promise<string[]> {
  return buildConfirmedArgs(async (prompt) => {
    const action = await prompt.ask('Aktion (create/update/disable): ')
    const argv = [action]
    if (action === 'create') {
      const scope = await prompt.ask('Geltungsbereich (global/line/station/disruption): ')
      argv.push('--scope', scope)
      if (scope !== 'global') {
        argv.push('--scope-id', await prompt.ask('Scope-ID: '))
      }
      const title = await prompt.ask('Titel (optional): ')
      if (title) argv.push('--title', title)
      argv.push('--text', await prompt.ask('Text (erlaubt: <b>, <i>, <u>, <s>, <br>): '))
      const validFrom = await prompt.ask('Gültig ab (ISO, optional): ')
      if (validFrom) argv.push('--valid-from', validFrom)
      const validUntil = await prompt.ask('Gültig bis (ISO, optional): ')
      if (validUntil) argv.push('--valid-until', validUntil)
    } else {
      argv.push('--id', await prompt.ask('Hinweis-ID: '))
      if (action === 'update') {
        const title = await prompt.ask('Neuer Titel (leer = unverändert, - = entfernen): ')
        if (title === '-') argv.push('--clear-title')
        else if (title) argv.push('--title', title)
        const text = await prompt.ask('Neuer Text (leer = unverändert): ')
        if (text.trim()) argv.push('--text', text)
        const validFrom = await prompt.ask('Gültig ab (ISO; leer = unverändert, - = entfernen): ')
        if (validFrom === '-') argv.push('--clear-valid-from')
        else if (validFrom) argv.push('--valid-from', validFrom)
        const validUntil = await prompt.ask('Gültig bis (ISO; leer = unverändert, - = entfernen): ')
        if (validUntil === '-') argv.push('--clear-valid-until')
        else if (validUntil) argv.push('--valid-until', validUntil)
        const enable = (
          await prompt.ask('Falls deaktiviert wieder aktivieren? (j/N): ')
        ).toLowerCase()
        if (enable === 'j') argv.push('--enable')
      }
    }
    return argv
  })
}

async function main(): Promise<void> {
  const suppliedArgv = process.argv.slice(2)
  const argv = shouldPromptInteractively(suppliedArgv) ? await interactiveArgs() : suppliedArgv
  const action = argv[0]
  if (!['create', 'update', 'disable'].includes(action ?? '')) {
    throw new Error('Usage: editorial-notices <create|update|disable> [options]')
  }

  const config = loadConfig()
  const logger = createLogger(config)
  const db = createDb(config, { max: 1 })
  try {
    if (action === 'create') {
      const { scopeType, scopeId } = parseScope(argv)
      const content = normalizeEditorialNoticeContent(
        flag(argv, '--title'),
        requiredFlag(argv, '--text'),
      )
      const validFrom = parseDate(flag(argv, '--valid-from'), '--valid-from')
      const validUntil = parseDate(flag(argv, '--valid-until'), '--valid-until')
      assertEditorialNoticeValidityWindow(validFrom, validUntil)
      const id = await createEditorialNotice(db, {
        scopeType,
        scopeId,
        ...content,
        validFrom,
        validUntil,
      })
      const notice = { id, scope_type: scopeType, scope_id: scopeId }
      logger.info({ notice }, 'editorial notice created')
    } else {
      const id = Number(requiredFlag(argv, '--id'))
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error('--id must be a positive integer')

      if (action === 'disable') {
        const result = await updateEditorialNotice(db, id, { enabled: false })
        if (!result) throw new Error(`No editorial notice found with id ${id}`)
      } else {
        const rawText = flag(argv, '--text')
        const rawTitle = flag(argv, '--title')
        const enabled = argv.includes('--enable') ? true : undefined
        const validFrom = argv.includes('--clear-valid-from')
          ? null
          : parseDate(flag(argv, '--valid-from'), '--valid-from')
        const validUntil = argv.includes('--clear-valid-until')
          ? null
          : parseDate(flag(argv, '--valid-until'), '--valid-until')
        const changesValidity =
          argv.includes('--valid-from') ||
          argv.includes('--valid-until') ||
          argv.includes('--clear-valid-from') ||
          argv.includes('--clear-valid-until')
        if (
          rawText === null &&
          rawTitle === null &&
          enabled === undefined &&
          !changesValidity &&
          !argv.includes('--clear-title')
        ) {
          throw new Error(
            'update requires --title, --text, --enable, validity flags, or --clear-title',
          )
        }
        if (changesValidity) {
          const current = await getEditorialNotice(db, id)
          if (!current) throw new Error(`No editorial notice found with id ${id}`)
          assertEditorialNoticeValidityWindow(
            argv.includes('--valid-from') || argv.includes('--clear-valid-from')
              ? validFrom
              : current.validFrom,
            argv.includes('--valid-until') || argv.includes('--clear-valid-until')
              ? validUntil
              : current.validUntil,
          )
        }
        // Title and text are normalized independently, so a title-only
        // update no longer needs a stand-in text to pass validation.
        const result = await updateEditorialNotice(db, id, {
          ...(rawText !== null ? { content: normalizeEditorialNoticeText(rawText) } : {}),
          ...(rawTitle !== null ? { title: normalizeEditorialNoticeTitle(rawTitle) } : {}),
          ...(argv.includes('--clear-title') ? { title: null } : {}),
          ...(enabled !== undefined ? { enabled } : {}),
          ...(argv.includes('--valid-from') || argv.includes('--clear-valid-from')
            ? { validFrom }
            : {}),
          ...(argv.includes('--valid-until') || argv.includes('--clear-valid-until')
            ? { validUntil }
            : {}),
        })
        if (!result) throw new Error(`No editorial notice found with id ${id}`)
      }
      logger.info({ id, action }, 'editorial notice updated')
    }
  } finally {
    await closeDb(db)
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})

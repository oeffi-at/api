// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { confirm, input, search, select, Separator } from '@inquirer/prompts'
import type { Kysely } from 'kysely'

import {
  assertEditorialNoticeValidityWindow,
  editorialNoticeStatus,
  normalizeEditorialNoticeText,
  normalizeEditorialNoticeTitle,
} from '../../../../modules/editorial-notices/editorial-notice.js'
import {
  createEditorialNotice,
  deleteEditorialNotice,
  getEditorialNotice,
  listAllEditorialNotices,
  updateEditorialNotice,
} from '../../../../modules/editorial-notices/editorial-notices-repository.js'
import type {
  EditorialNotice,
  EditorialNoticePatch,
} from '../../../../modules/editorial-notices/editorial-notices-repository.js'
import type { DB, EditorialNoticeScope } from '../../types.js'
import {
  DATE_INPUT_HELP,
  formatVienna,
  parseViennaDateInput,
  startOfViennaDay,
} from '../../../time/vienna-date-input.js'
import { SCOPE_LABELS, noticeChoiceName, noticeDiff, noticeSummary } from './format.js'
import type { NoticeDraft } from './format.js'
import {
  describeScopeTarget,
  findLineName,
  searchActiveDisruptions,
  searchMonitorStations,
} from './scope-lookup.js'

/**
 * Easy-mode editorial notices (issue #40): list, show, create, edit,
 * disable/enable and delete — with pickers instead of ids and human dates
 * instead of ISO timestamps. Every write shows a summary first and needs a
 * confirmation; a hard delete needs the exact word JA, like the other
 * maintenance CLIs. Notices are served uncached (editorial-notices.route.ts),
 * so a change is visible immediately without a cache bump.
 */

const DAY_MS = 24 * 60 * 60 * 1000

function say(text = ''): void {
  process.stdout.write(`${text}\n`)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// ── Eingaben ────────────────────────────────────────────────────────────

async function askScope(
  db: Kysely<DB>,
): Promise<{ scopeType: EditorialNoticeScope; scopeId: string | null }> {
  const scopeType = await select<EditorialNoticeScope>({
    message: 'Wo soll der Hinweis erscheinen?',
    choices: [
      { name: SCOPE_LABELS.global, value: 'global', description: 'Auf allen Seiten' },
      { name: 'Bei einer Linie', value: 'line' },
      { name: 'Bei einer Station (Abfahrtsmonitor)', value: 'station' },
      { name: 'Bei einer Störung', value: 'disruption' },
    ],
  })

  if (scopeType === 'global') {
    return { scopeType, scopeId: null }
  }

  if (scopeType === 'line') {
    let lineName: string | null = null
    await input({
      message: 'Linie (z. B. U1, 13A, D):',
      validate: async (value) => {
        lineName = await findLineName(db, value)
        return lineName ? true : `Keine aktive Linie „${value.trim()}“ gefunden.`
      },
    })
    return { scopeType, scopeId: lineName }
  }

  const find = scopeType === 'station' ? searchMonitorStations : searchActiveDisruptions
  const scopeId = await search<string>({
    message:
      scopeType === 'station'
        ? 'Station suchen (Name eintippen):'
        : 'Aktive Störung suchen (Titel oder ID eintippen):',
    source: async (term) => {
      if (!term || term.trim().length < 2) {
        return []
      }
      const candidates = await find(db, term)
      return candidates.map((candidate) => ({ name: candidate.label, value: candidate.id }))
    },
  })
  return { scopeType, scopeId }
}

async function askTitle(current: string | null = null): Promise<string | null> {
  const raw = await input({
    message: 'Titel (optional, Enter = kein Titel):',
    default: current ?? undefined,
    validate: (value) => {
      if (value.trim() === '') return true
      try {
        normalizeEditorialNoticeTitle(value)
        return true
      } catch {
        return 'Der Titel darf höchstens 120 Zeichen haben.'
      }
    },
  })
  return raw.trim() === '' ? null : normalizeEditorialNoticeTitle(raw)
}

async function askText(current?: string): Promise<{ text: string; textHtml: string }> {
  say(
    '  Erlaubte Formatierung: <b>fett</b>, <i>kursiv</i>, <u>unterstrichen</u>, <s>durchgestrichen</s>, <br> für einen Zeilenumbruch.',
  )
  const raw = await input({
    message: 'Text:',
    default: current,
    validate: (value) => {
      try {
        normalizeEditorialNoticeText(value)
        return true
      } catch {
        return 'Der Text muss 1 bis 1000 Zeichen haben.'
      }
    },
  })
  return normalizeEditorialNoticeText(raw)
}

/** Free-text date entry with immediate feedback; empty = `null`. */
async function askDate(message: string): Promise<Date | null> {
  const raw = await input({
    message: `${message} (${DATE_INPUT_HELP}):`,
    validate: (value) => {
      try {
        parseViennaDateInput(value, new Date())
        return true
      } catch (error) {
        return errorMessage(error)
      }
    },
  })
  const date = parseViennaDateInput(raw, new Date())
  if (date) {
    say(`  = ${formatVienna(date)} (Wiener Zeit)`)
  }
  return date
}

async function askValidFrom(): Promise<Date | null> {
  const now = new Date()
  const tomorrowMorning = new Date(startOfViennaDay(now, 1).getTime() + 5 * 60 * 60 * 1000)
  const choice = await select<'now' | 'tomorrow' | 'custom'>({
    message: 'Ab wann soll der Hinweis sichtbar sein?',
    choices: [
      { name: 'Sofort', value: 'now' },
      { name: `Morgen früh (${formatVienna(tomorrowMorning)})`, value: 'tomorrow' },
      { name: 'Datum/Uhrzeit eingeben …', value: 'custom' },
    ],
  })
  if (choice === 'now') return null
  if (choice === 'tomorrow') return tomorrowMorning
  return askDate('Gültig ab')
}

async function askValidUntil(validFrom: Date | null): Promise<Date | null> {
  const base = validFrom ?? new Date()
  const endOfStartDay = startOfViennaDay(base, 1)
  const inOneDay = new Date(base.getTime() + DAY_MS)
  const inOneWeek = new Date(base.getTime() + 7 * DAY_MS)
  const from = validFrom ? 'ab Beginn' : 'ab jetzt'

  for (;;) {
    const choice = await select<'open' | 'endOfDay' | 'day' | 'week' | 'custom'>({
      message: 'Bis wann soll der Hinweis sichtbar sein?',
      choices: [
        { name: 'Bis auf Weiteres (manuell beenden)', value: 'open' },
        { name: `Bis Tagesende (${formatVienna(endOfStartDay)})`, value: 'endOfDay' },
        { name: `1 Tag ${from} (${formatVienna(inOneDay)})`, value: 'day' },
        { name: `1 Woche ${from} (${formatVienna(inOneWeek)})`, value: 'week' },
        { name: 'Datum/Uhrzeit eingeben …', value: 'custom' },
      ],
    })
    const validUntil =
      choice === 'open'
        ? null
        : choice === 'endOfDay'
          ? endOfStartDay
          : choice === 'day'
            ? inOneDay
            : choice === 'week'
              ? inOneWeek
              : await askDate('Gültig bis')
    try {
      assertEditorialNoticeValidityWindow(validFrom, validUntil)
      return validUntil
    } catch {
      say('  Das Ende muss nach dem Beginn liegen. Bitte erneut wählen.')
    }
  }
}

// ── Aktionen ────────────────────────────────────────────────────────────

async function createNotice(db: Kysely<DB>): Promise<void> {
  const scope = await askScope(db)
  const title = await askTitle()
  const content = await askText()
  const validFrom = await askValidFrom()
  const validUntil = await askValidUntil(validFrom)

  const draft: NoticeDraft = { ...scope, title, ...content, validFrom, validUntil }
  say('\nNeuer Hinweis:')
  say(noticeSummary(draft, new Date()))
  if (!(await confirm({ message: 'Hinweis so anlegen?', default: true }))) {
    say('Abgebrochen – nichts gespeichert.')
    return
  }
  const id = await createEditorialNotice(db, draft)
  say(`✔ Hinweis #${id} angelegt.`)
}

async function showNotice(db: Kysely<DB>, notice: EditorialNotice): Promise<void> {
  const target = await describeScopeTarget(db, notice.scopeType, notice.scopeId)
  say(`\nHinweis #${notice.id}${target ? ` – ${target}` : ''}`)
  say(noticeSummary(notice, new Date()))
  say(
    `  Angelegt:   ${formatVienna(notice.createdAt)}, zuletzt geändert: ${formatVienna(notice.updatedAt)}`,
  )
  say()
}

async function editNotice(db: Kysely<DB>, notice: EditorialNotice): Promise<void> {
  const draft: NoticeDraft = { ...notice }
  const patch: EditorialNoticePatch = {}

  for (;;) {
    const field = await select<'title' | 'text' | 'validity' | 'save' | 'cancel'>({
      message: `Hinweis #${notice.id} bearbeiten – was ändern?`,
      choices: [
        { name: `Titel (${draft.title ?? 'kein Titel'})`, value: 'title' },
        { name: 'Text', value: 'text' },
        { name: 'Gültigkeit', value: 'validity' },
        new Separator(),
        { name: 'Speichern', value: 'save' },
        { name: 'Abbrechen', value: 'cancel' },
      ],
    })
    if (field === 'cancel') {
      say('Abgebrochen – nichts gespeichert.')
      return
    }
    if (field === 'title') {
      draft.title = await askTitle(draft.title)
      patch.title = draft.title
    } else if (field === 'text') {
      const content = await askText(draft.textHtml)
      draft.text = content.text
      draft.textHtml = content.textHtml
      patch.content = content
    } else if (field === 'validity') {
      draft.validFrom = await askValidFrom()
      draft.validUntil = await askValidUntil(draft.validFrom)
      patch.validFrom = draft.validFrom
      patch.validUntil = draft.validUntil
    } else {
      const diff = noticeDiff(notice, draft)
      if (diff.length === 0) {
        say('Keine Änderungen.')
        return
      }
      say('\nÄnderungen:')
      say(diff.join('\n'))
      if (!(await confirm({ message: 'Änderungen speichern?', default: true }))) {
        continue
      }
      await updateEditorialNotice(db, notice.id, patch)
      say(`✔ Hinweis #${notice.id} gespeichert.`)
      return
    }
  }
}

async function toggleNotice(db: Kysely<DB>, notice: EditorialNotice): Promise<void> {
  const enable = !notice.enabled
  const question = enable
    ? `Hinweis #${notice.id} wieder aktivieren?`
    : `Hinweis #${notice.id} deaktivieren? (Er bleibt gespeichert und lässt sich wieder aktivieren.)`
  if (!(await confirm({ message: question, default: true }))) {
    return
  }
  await updateEditorialNotice(db, notice.id, { enabled: enable })
  say(`✔ Hinweis #${notice.id} ${enable ? 'aktiviert' : 'deaktiviert'}.`)
}

async function deleteNotice(db: Kysely<DB>, notice: EditorialNotice): Promise<boolean> {
  say(`\nEndgültig löschen – das lässt sich nicht rückgängig machen:`)
  say(noticeSummary(notice, new Date()))
  const answer = await input({ message: 'Zum Löschen JA eingeben (alles andere bricht ab):' })
  if (answer.trim() !== 'JA') {
    say('Abgebrochen – nichts gelöscht.')
    return false
  }
  await deleteEditorialNotice(db, notice.id)
  say(`✔ Hinweis #${notice.id} gelöscht.`)
  return true
}

async function noticeActions(db: Kysely<DB>, id: number): Promise<void> {
  for (;;) {
    const notice = await getEditorialNotice(db, id)
    if (!notice) {
      say(`Hinweis #${id} gibt es nicht mehr.`)
      return
    }
    await showNotice(db, notice)
    const action = await select<'edit' | 'toggle' | 'delete' | 'back'>({
      message: 'Aktion:',
      choices: [
        { name: 'Bearbeiten', value: 'edit' },
        { name: notice.enabled ? 'Deaktivieren' : 'Aktivieren', value: 'toggle' },
        { name: 'Endgültig löschen', value: 'delete' },
        new Separator(),
        { name: 'Zurück', value: 'back' },
      ],
    })
    if (action === 'back') return
    if (action === 'edit') await editNotice(db, notice)
    if (action === 'toggle') await toggleNotice(db, notice)
    if (action === 'delete' && (await deleteNotice(db, notice))) return
  }
}

async function pickNotice(db: Kysely<DB>, includeInactive: boolean): Promise<number | null> {
  const now = new Date()
  const notices = (await listAllEditorialNotices(db)).filter((notice) => {
    const status = editorialNoticeStatus(notice, now)
    return includeInactive || status === 'active' || status === 'scheduled'
  })
  if (notices.length === 0) {
    say(includeInactive ? 'Es gibt noch keine Hinweise.' : 'Keine aktiven oder geplanten Hinweise.')
    return null
  }
  const choice = await select<number | 'back'>({
    message: 'Hinweis auswählen:',
    pageSize: 15,
    choices: [
      ...notices.map((notice) => ({ name: noticeChoiceName(notice, now), value: notice.id })),
      new Separator(),
      { name: 'Zurück', value: 'back' as const },
    ],
  })
  return choice === 'back' ? null : choice
}

export async function editorialNoticesMenu(db: Kysely<DB>): Promise<void> {
  for (;;) {
    const choice = await select<'create' | 'current' | 'all' | 'back'>({
      message: 'Redaktionelle Hinweise',
      choices: [
        { name: 'Neuen Hinweis erstellen', value: 'create' },
        { name: 'Aktive und geplante Hinweise', value: 'current' },
        { name: 'Alle Hinweise (auch abgelaufene/deaktivierte)', value: 'all' },
        new Separator(),
        { name: 'Zurück', value: 'back' },
      ],
    })
    if (choice === 'back') return
    try {
      if (choice === 'create') {
        await createNotice(db)
      } else {
        const id = await pickNotice(db, choice === 'all')
        if (id !== null) await noticeActions(db, id)
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'ExitPromptError') throw error
      say(`✖ ${errorMessage(error)}`)
    }
  }
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'

import type { DB, EditorialNoticeScope } from '../../platform/database/types.js'

export interface ActiveEditorialNotice {
  id: number
  scopeType: EditorialNoticeScope
  scopeId: string | null
  title: string | null
  text: string
  textHtml: string
  validFrom: Date | null
  validUntil: Date | null
}

export async function listActiveEditorialNotices(
  db: Kysely<DB>,
  filter: { scopeType?: EditorialNoticeScope; scopeId?: string },
  now = new Date(),
): Promise<ActiveEditorialNotice[]> {
  let query = db
    .selectFrom('editorial_notices')
    .select([
      'id',
      'scope_type',
      'scope_id',
      'title',
      'text',
      'text_html',
      'valid_from',
      'valid_until',
    ])
    .where('enabled', '=', true)
    .where((eb) => eb.or([eb('valid_from', 'is', null), eb('valid_from', '<=', now)]))
    .where((eb) => eb.or([eb('valid_until', 'is', null), eb('valid_until', '>', now)]))
    .orderBy('created_at')

  if (filter.scopeType !== undefined) {
    query = query.where('scope_type', '=', filter.scopeType)
  }
  if (filter.scopeId !== undefined) {
    query = query.where('scope_id', '=', filter.scopeId)
  }

  return (await query.execute()).map((row) => ({
    id: row.id,
    scopeType: row.scope_type,
    scopeId: row.scope_id,
    title: row.title,
    text: row.text,
    textHtml: row.text_html,
    validFrom: row.valid_from,
    validUntil: row.valid_until,
  }))
}

/**
 * Write side, used only by the maintenance CLIs (platform/database/cli/
 * editorial-notices.ts and oeffi-cli.ts) — there is deliberately no public
 * write API. Callers normalize and validate
 * (editorial-notice.ts) before writing; the table's CHECK constraints are
 * the last line of defense, not the first.
 */

export interface EditorialNotice extends ActiveEditorialNotice {
  enabled: boolean
  createdAt: Date
  updatedAt: Date
}

const NOTICE_COLUMNS = [
  'id',
  'scope_type',
  'scope_id',
  'title',
  'text',
  'text_html',
  'enabled',
  'valid_from',
  'valid_until',
  'created_at',
  'updated_at',
] as const

function toNotice(row: {
  id: number
  scope_type: EditorialNoticeScope
  scope_id: string | null
  title: string | null
  text: string
  text_html: string
  enabled: boolean
  valid_from: Date | null
  valid_until: Date | null
  created_at: Date
  updated_at: Date
}): EditorialNotice {
  return {
    id: row.id,
    scopeType: row.scope_type,
    scopeId: row.scope_id,
    title: row.title,
    text: row.text,
    textHtml: row.text_html,
    enabled: row.enabled,
    validFrom: row.valid_from,
    validUntil: row.valid_until,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/** Every notice, including disabled and expired ones — newest first. */
export async function listAllEditorialNotices(db: Kysely<DB>): Promise<EditorialNotice[]> {
  const rows = await db
    .selectFrom('editorial_notices')
    .select(NOTICE_COLUMNS)
    .orderBy('id', 'desc')
    .execute()
  return rows.map(toNotice)
}

export async function getEditorialNotice(
  db: Kysely<DB>,
  id: number,
): Promise<EditorialNotice | null> {
  const row = await db
    .selectFrom('editorial_notices')
    .select(NOTICE_COLUMNS)
    .where('id', '=', id)
    .executeTakeFirst()
  return row ? toNotice(row) : null
}

export interface NewEditorialNotice {
  scopeType: EditorialNoticeScope
  scopeId: string | null
  title: string | null
  text: string
  textHtml: string
  validFrom: Date | null
  validUntil: Date | null
}

/** Intentionally not idempotent — every call creates a new notice. */
export async function createEditorialNotice(
  db: Kysely<DB>,
  notice: NewEditorialNotice,
): Promise<number> {
  const row = await db
    .insertInto('editorial_notices')
    .values({
      scope_type: notice.scopeType,
      scope_id: notice.scopeId,
      title: notice.title,
      text: notice.text,
      text_html: notice.textHtml,
      valid_from: notice.validFrom,
      valid_until: notice.validUntil,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return row.id
}

/** Only the fields present are changed; `null` clears a nullable field. */
export interface EditorialNoticePatch {
  title?: string | null
  content?: { text: string; textHtml: string }
  enabled?: boolean
  validFrom?: Date | null
  validUntil?: Date | null
}

/** Returns `false` when no notice has this id. */
export async function updateEditorialNotice(
  db: Kysely<DB>,
  id: number,
  patch: EditorialNoticePatch,
): Promise<boolean> {
  const result = await db
    .updateTable('editorial_notices')
    .set({
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.content !== undefined
        ? { text: patch.content.text, text_html: patch.content.textHtml }
        : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.validFrom !== undefined ? { valid_from: patch.validFrom } : {}),
      ...(patch.validUntil !== undefined ? { valid_until: patch.validUntil } : {}),
      updated_at: new Date(),
    })
    .where('id', '=', id)
    .returning('id')
    .executeTakeFirst()
  return result !== undefined
}

/** Hard delete. Returns `false` when no notice has this id. */
export async function deleteEditorialNotice(db: Kysely<DB>, id: number): Promise<boolean> {
  const result = await db
    .deleteFrom('editorial_notices')
    .where('id', '=', id)
    .returning('id')
    .executeTakeFirst()
  return result !== undefined
}

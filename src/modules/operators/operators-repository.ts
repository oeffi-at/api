// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'

import type { DB } from '../../platform/database/types.js'
import type { OperatorRef } from '../shared/reference-dtos.js'

export interface OperatorRow extends OperatorRef {
  providerId: string
  active: boolean
}

function toOperatorRow(row: {
  id: number
  slug: string
  name: string
  provider_id: string
  active: boolean
}): OperatorRow {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    providerId: row.provider_id,
    active: row.active,
  }
}

export async function findOperatorBySlug(
  db: Kysely<DB>,
  slug: string,
): Promise<OperatorRow | null> {
  const row = await db
    .selectFrom('operators')
    .selectAll()
    .where('slug', '=', slug)
    .executeTakeFirst()
  return row ? toOperatorRow(row) : null
}

export async function listOperators(db: Kysely<DB>): Promise<OperatorRow[]> {
  const rows = await db.selectFrom('operators').selectAll().orderBy('name').execute()
  return rows.map(toOperatorRow)
}

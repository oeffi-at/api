// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'

import type { DB } from '../../platform/database/types.js'
import { isNewsDisplayCategory } from './domain/category-scope.js'
import type { RawFeedCategory, RawFeedCategoryGroup } from './provider.js'

/**
 * Keeps `category_groups`/`categories` in sync with what a feed batch
 * declares — port of legacy's check_category_groups()/check_categories()
 * (import_disruptions.php) and check_poi_category_groups()/
 * check_poi_categories() (import_news.php), which insert-if-missing on
 * every import run. Upserted rather than
 * insert-if-missing here so a category's title/group can also be
 * corrected if Wiener Linien changes it, not just newly-seen ones added.
 *
 * Must run before modules/disruptions/disruptions-repository.ts's
 * importDisruptionsBatch() — disruptions.category_id is a NOT NULL FK
 * into `categories`.
 */

export async function upsertCategoryGroups(
  db: Kysely<DB>,
  groups: RawFeedCategoryGroup[],
): Promise<void> {
  if (groups.length === 0) {
    return
  }
  await db
    .insertInto('category_groups')
    .values(groups.map((group) => ({ id: group.id, name: group.name })))
    .onConflict((oc) => oc.column('id').doUpdateSet((eb) => ({ name: eb.ref('excluded.name') })))
    .execute()
}

export async function upsertCategories(
  db: Kysely<DB>,
  categories: RawFeedCategory[],
): Promise<void> {
  if (categories.length === 0) {
    return
  }
  await db
    .insertInto('categories')
    .values(
      categories.map((category) => ({
        id: category.id,
        group_id: category.groupId,
        name: category.name,
        title: category.title,
        short_name: null,
        is_news: isNewsDisplayCategory(category.id),
      })),
    )
    .onConflict((oc) =>
      oc.column('id').doUpdateSet((eb) => ({
        group_id: eb.ref('excluded.group_id'),
        name: eb.ref('excluded.name'),
        title: eb.ref('excluded.title'),
        is_news: eb.ref('excluded.is_news'),
      })),
    )
    .execute()
}

export interface CategoryListItem {
  id: number
  groupId: number | null
  groupName: string | null
  name: string
  title: string
  shortName: string | null
  isNews: boolean
}

/** For GET /v1/categories, optionally filtered by `?group=`. */
export async function listCategories(
  db: Kysely<DB>,
  groupId?: number,
): Promise<CategoryListItem[]> {
  let query = db
    .selectFrom('categories')
    .leftJoin('category_groups', 'category_groups.id', 'categories.group_id')
    .select([
      'categories.id as id',
      'categories.group_id as group_id',
      'category_groups.name as group_name',
      'categories.name as name',
      'categories.title as title',
      'categories.short_name as short_name',
      'categories.is_news as is_news',
    ])
    .orderBy('categories.id')

  if (groupId !== undefined) {
    query = query.where('categories.group_id', '=', groupId)
  }

  const rows = await query.execute()
  return rows.map((row) => ({
    id: row.id,
    groupId: row.group_id,
    groupName: row.group_name,
    name: row.name,
    title: row.title,
    shortName: row.short_name,
    isNews: row.is_news,
  }))
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Two distinct category-based classifications, both derived from the same
 * raw category id but answering different questions — kept as separate
 * named predicates so they are never accidentally conflated:
 *
 *  - isNewsSourceCategory: does this category belong to the newsList
 *    feed's management scope (ImportRun/SourceStatus source "wl_news")?
 *    Mirrors legacy's exact merge/deletion-guard exclusion set
 *    `category IN (-1, 13296)` from merge_traffic_infos.php /
 *    import_news.php — this is what
 *    scopes the repository's deletion-guarded termination separately per
 *    source.
 *  - isNewsDisplayCategory: should the public API's `is_news` flag be
 *    true? Mirrors the frontend's `category_id === 13296` magic number — deliberately narrower: category -1
 *    (aufzugsservice) is elevator content, not "news" in the display sense.
 */

export const NEWS_SOURCE_CATEGORY_IDS: readonly number[] = [-1, 13296]
export const NEWS_DISPLAY_CATEGORY_ID = 13296

export function isNewsSourceCategory(categoryId: number): boolean {
  return NEWS_SOURCE_CATEGORY_IDS.includes(categoryId)
}

export function isNewsDisplayCategory(categoryId: number): boolean {
  return categoryId === NEWS_DISPLAY_CATEGORY_ID
}

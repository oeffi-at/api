// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'

import type { DB } from '../../platform/database/types.js'
import { campaignTitleKey } from './domain/campaign.js'

/**
 * ADR-0050: mark a text as a campaign, or take the mark back. The mark is
 * keyed by provider and normalized title, so every disruption with that
 * text — earlier ones and later repetitions — reads as a campaign at once.
 * No disruption row changes.
 */

export interface CampaignPlan {
  providerId: string
  title: string
  titleKey: string
  /** Disruptions with the same key (all of them, ended ones included). */
  matching: Array<{ publicId: string; status: string; firstSeenAt: Date }>
  alreadyMarked: boolean
}

export async function planCampaign(db: Kysely<DB>, publicId: string): Promise<CampaignPlan> {
  const row = await db
    .selectFrom('disruptions')
    .select(['provider_id', 'title'])
    .where('public_id', '=', publicId)
    .executeTakeFirst()
  if (!row) {
    throw new Error(`Keine Störung mit der ID ${publicId}`)
  }
  const titleKey = campaignTitleKey(row.title)
  if (titleKey === '') {
    throw new Error(`Die Störung ${publicId} hat keinen Titel, der sich kennzeichnen lässt`)
  }
  // The key is normalized in TypeScript; a coarse SQL prefilter on the first
  // word keeps the scan small, the exact match happens here.
  const firstWord = titleKey.split(' ')[0]!
  const candidates = await db
    .selectFrom('disruptions')
    .select(['public_id', 'title', 'status', 'first_seen_at'])
    .where('provider_id', '=', row.provider_id)
    .where('title', 'ilike', `%${firstWord.replace(/[%_\\]/g, '\\$&')}%`)
    .orderBy('first_seen_at')
    .execute()
  const marked = await db
    .selectFrom('campaign_titles')
    .select('title_key')
    .where('provider_id', '=', row.provider_id)
    .where('title_key', '=', titleKey)
    .executeTakeFirst()
  return {
    providerId: row.provider_id,
    title: row.title.replace(/\s+/g, ' ').trim(),
    titleKey,
    matching: candidates
      .filter((c) => campaignTitleKey(c.title) === titleKey)
      .map((c) => ({ publicId: c.public_id, status: c.status, firstSeenAt: c.first_seen_at })),
    alreadyMarked: marked !== undefined,
  }
}

export async function markCampaign(db: Kysely<DB>, plan: CampaignPlan): Promise<void> {
  await db
    .insertInto('campaign_titles')
    .values({ provider_id: plan.providerId, title_key: plan.titleKey, title: plan.title })
    .onConflict((oc) => oc.columns(['provider_id', 'title_key']).doNothing())
    .execute()
}

export async function unmarkCampaign(db: Kysely<DB>, plan: CampaignPlan): Promise<void> {
  await db
    .deleteFrom('campaign_titles')
    .where('provider_id', '=', plan.providerId)
    .where('title_key', '=', plan.titleKey)
    .execute()
}

export async function listCampaigns(
  db: Kysely<DB>,
): Promise<Array<{ providerId: string; title: string; markedAt: Date }>> {
  const rows = await db
    .selectFrom('campaign_titles')
    .select(['provider_id', 'title', 'marked_at'])
    .orderBy('marked_at', 'desc')
    .execute()
  return rows.map((r) => ({ providerId: r.provider_id, title: r.title, markedAt: r.marked_at }))
}

/**
 * Ids of all disruptions whose text is marked as a campaign (ADR-0050,
 * Nachtrag 2026-12-05: campaigns are not counted in statistics and not
 * listed in feeds). Same matching as at read time: a coarse SQL prefilter on
 * the first word, the exact match on the normalized key in TypeScript.
 */
export async function campaignDisruptionIds(db: Kysely<DB>): Promise<number[]> {
  const marks = await db
    .selectFrom('campaign_titles')
    .select(['provider_id', 'title_key'])
    .execute()
  const ids: number[] = []
  for (const mark of marks) {
    const firstWord = mark.title_key.split(' ')[0]!
    const candidates = await db
      .selectFrom('disruptions')
      .select(['id', 'title'])
      .where('provider_id', '=', mark.provider_id)
      .where('title', 'ilike', `%${firstWord.replace(/[%_\\]/g, '\\$&')}%`)
      .execute()
    for (const c of candidates) {
      if (campaignTitleKey(c.title) === mark.title_key) ids.push(c.id)
    }
  }
  return ids
}

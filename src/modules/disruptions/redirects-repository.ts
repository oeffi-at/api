// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'

import type { DB } from '../../platform/database/types.js'

/**
 * ADR-0007's "Slug mit numerischem Fallback/Redirect" mechanism (Phase 3):
 * a legacy numeric `traffic_info.id` maps to the disruption it was
 * migrated into, so `GET /v1/disruptions/{id}` can resolve an old,
 * previously-indexed numeric URL to the disruption's current slug instead
 * of 404ing.
 *
 * `insertDisruptionRedirect` is unused by anything today — it is the write
 * side the future data-migration script (blocked, see ROADMAP.md's open
 * decisions before Phase 3) will call once real legacy data and a
 * verified `traffic_info_group` schema are available. Kept here, not
 * deferred, because it is the natural counterpart to the read side and
 * documents the intended integration point.
 */

export async function findCurrentSlugByLegacyId(
  db: Kysely<DB>,
  legacyId: string,
): Promise<string | null> {
  const row = await db
    .selectFrom('disruption_redirects')
    .innerJoin('disruptions', 'disruptions.id', 'disruption_redirects.disruption_id')
    .select('disruptions.public_id as public_id')
    .where('disruption_redirects.legacy_id', '=', legacyId)
    .executeTakeFirst()
  return row?.public_id ?? null
}

export async function insertDisruptionRedirect(
  db: Kysely<DB>,
  legacyId: string,
  disruptionId: number,
): Promise<void> {
  await db
    .insertInto('disruption_redirects')
    .values({ legacy_id: legacyId, disruption_id: disruptionId })
    .onConflict((oc) =>
      oc
        .column('legacy_id')
        .doUpdateSet((eb) => ({ disruption_id: eb.ref('excluded.disruption_id') })),
    )
    .execute()
}

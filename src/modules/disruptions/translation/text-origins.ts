// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely } from 'kysely'

import type { DB } from '../../../platform/database/types.js'
import type { TranslationWatermark } from '../../translations/translation-cache-repository.js'

/**
 * "Only new data" for machine translation (ADR-0034) — which German text
 * versions count as new.
 *
 * A text's ORIGIN is the version where it first appeared: the latest
 * version at or before the one in question whose text differs from its
 * direct predecessor (or version 1). A pure end-time/status/relation
 * refresh writes a new disruption_versions row with unchanged text, so it
 * never moves the origin — and therefore never makes old text "new".
 *
 * A text is eligible for translation iff its origin was written after the
 * feature was activated — by BOTH measures of the persisted watermark: a
 * version id at or above the boundary (ids are allocated monotonically)
 * and a valid_from not before the activation time (excludes rows inserted
 * later but carrying historical timestamps, e.g. a legacy re-import or a
 * rewind repair). Either check failing makes the text pre-feature.
 */

export interface TextOrigin {
  versionId: number
  validFrom: Date
}

export function isEligibleOrigin(
  origin: TextOrigin,
  watermark: TranslationWatermark | null,
): boolean {
  return (
    watermark !== null &&
    origin.versionId >= watermark.firstEligibleVersionId &&
    origin.validFrom.getTime() >= watermark.activatedAt.getTime()
  )
}

/**
 * Origin of each disruption's CURRENT text — the (title, description)
 * pair, compared as plain text so a re-mirrored `<img src>` alone is not
 * new text. One batched window query for all ids, keyed by
 * `String(disruptionId)` (bigint ids arrive from `pg` as strings).
 */
export async function loadCurrentTextOrigins(
  db: Kysely<DB>,
  disruptionIds: Array<number | string>,
): Promise<Map<string, TextOrigin>> {
  const map = new Map<string, TextOrigin>()
  if (disruptionIds.length === 0) {
    return map
  }
  const ids = [...new Set(disruptionIds.map((id) => Number(id)))]
  const result = await sql<{ disruption_id: string; id: string; valid_from: Date }>`
    SELECT DISTINCT ON (v.disruption_id) v.disruption_id, v.id, v.valid_from
    FROM (
      SELECT disruption_id, id, version_no, valid_from,
        (lag(title) OVER w IS DISTINCT FROM title
          OR lag(description) OVER w IS DISTINCT FROM description) AS text_changed
      FROM disruption_versions
      WHERE disruption_id = ANY(${ids}::bigint[])
      WINDOW w AS (PARTITION BY disruption_id ORDER BY version_no)
    ) v
    WHERE v.text_changed
    ORDER BY v.disruption_id, v.version_no DESC
  `.execute(db)
  for (const row of result.rows) {
    map.set(String(row.disruption_id), {
      versionId: Number(row.id),
      validFrom: row.valid_from,
    })
  }
  return map
}

export interface VersionTextRow {
  id: number | string
  versionNo: number
  validFrom: Date
  description: string
}

/**
 * Origin of each version's DESCRIPTION (the text the public history
 * shows), keyed by `String(versionId)`. Pure — see text-origins.test.ts.
 */
export function computeDescriptionOrigins(versions: VersionTextRow[]): Map<string, TextOrigin> {
  const sorted = [...versions].sort((a, b) => a.versionNo - b.versionNo)
  const origins = new Map<string, TextOrigin>()
  let origin: TextOrigin | null = null
  let previous: VersionTextRow | null = null
  for (const version of sorted) {
    if (previous === null || origin === null || previous.description !== version.description) {
      origin = { versionId: Number(version.id), validFrom: version.validFrom }
    }
    origins.set(String(version.id), origin)
    previous = version
  }
  return origins
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'

import { listDisruptions } from '../../modules/disruptions/disruptions-read-repository.js'
import type { DisruptionListItem } from '../../modules/disruptions/disruptions-read-repository.js'
import { listLines } from '../../modules/lines/lines-repository.js'
import type { DB } from '../../platform/database/types.js'
import { MAX_PER_PAGE } from './dto.js'
import { resolveLocationScopes, toPublicDisruption } from './disruption-model.js'

export type PublicDisruption = ReturnType<typeof toPublicDisruption>

/**
 * Aktuelle und angekündigte Störungen der Wiener Linien auf diesen Linien
 * (ADR-0056, T3), in der öffentlichen Form mit aufgelöstem Ort (ADR-0027).
 * Eine Abfrage für alle Fahrten einer Suche; zugeordnet wird danach rein
 * (`disruptionsForLeg`). Seitenweise wie die Störungen einer Haltestelle,
 * damit an einem Tag mit vielen Meldungen keine still wegfällt.
 */
export async function loadLineDisruptions(
  db: Kysely<DB>,
  lineNames: string[],
): Promise<PublicDisruption[]> {
  const names = [...new Set(lineNames)]
  if (names.length === 0) return []
  const lines = await listLines(db, { operatorSlug: 'wiener-linien', nameIn: names })
  if (lines.length === 0) return []

  const items: DisruptionListItem[] = []
  for (let page = 1; ; page += 1) {
    const result = await listDisruptions(db, {
      status: 'active',
      provider: 'wiener-linien',
      lineIds: lines.map((line) => line.id),
      lifecycle: ['active', 'planned'],
      skipTotal: true,
      page,
      perPage: MAX_PER_PAGE,
    })
    items.push(...result.items)
    if (result.items.length < MAX_PER_PAGE) break
  }
  const locations = await resolveLocationScopes(db, items)
  return items.map((item) => toPublicDisruption(item, locations.get(item.id)))
}

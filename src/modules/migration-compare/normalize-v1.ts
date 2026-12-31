// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { ComparableDisruption } from './comparable-disruption.js'

/** The public v1 shape (see api/v1/disruptions.route.ts's disruptionSchema) — kept as a local, minimal interface rather than importing the route module, to keep this comparison tool decoupled from the live API's own route wiring. */
export interface V1Disruption {
  kind: string
  category: { title: string }
  title: string
  status: 'active' | 'deleted'
  start_time: string | null
  end_time: string | null
  impacts: Array<{ line: string | null }>
}

export interface V1DisruptionListResponse {
  data: V1Disruption[]
  meta: { pagination: { page: number; per_page: number; total_items: number; total_pages: number } }
}

function toEpochSeconds(iso: string | null): number | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000)
}

export function normalizeV1Disruption(d: V1Disruption): ComparableDisruption {
  return {
    title: d.title.trim(),
    startTimeEpoch: toEpochSeconds(d.start_time),
    endTimeEpoch: toEpochSeconds(d.end_time),
    kind: d.kind,
    categoryTitle: d.category.title,
    deleted: d.status === 'deleted',
    lineNames: [
      ...new Set(d.impacts.map((i) => i.line).filter((l): l is string => l !== null)),
    ].sort(),
  }
}

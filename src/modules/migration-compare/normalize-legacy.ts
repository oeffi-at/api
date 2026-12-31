// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { ComparableDisruption } from './comparable-disruption.js'

/**
 * Legacy v2 `GET /api/v2/disruptions` list shape — read directly from
 * the legacy system, not guessed: envelope and error
 * form from `libs/API/Response.php` (no outer wrapper, the array below IS
 * the response body) and `libs/API/V2/DisruptionsController.php::index()`;
 * per-item fields from `libs/Database/Repositories/DisruptionRepository.php`
 * (`fetchDisruptionDetails()`/enrichment methods).
 */
export interface LegacyDisruption {
  id: number
  title: string
  description: string
  description_html: string
  start_time: number | null
  end_time: number | null
  resume_time: number | null
  category: string
  category_id: number
  deleted: boolean
  timestamp_deleted: number | null
  ids: number[]
  kind: string
  lines: string[]
  stations: string[]
}

export interface LegacyDisruptionListResponse {
  disruptions: LegacyDisruption[]
  pagination: {
    current: number
    first: number
    previous: number | null
    next: number | null
    last: number
    total: number
    per_page: number
  } | null
}

export function normalizeLegacyDisruption(d: LegacyDisruption): ComparableDisruption {
  return {
    title: d.title.trim(),
    startTimeEpoch: d.start_time,
    endTimeEpoch: d.end_time,
    kind: d.kind,
    categoryTitle: d.category,
    deleted: d.deleted,
    lineNames: [...new Set(d.lines)].sort(),
  }
}

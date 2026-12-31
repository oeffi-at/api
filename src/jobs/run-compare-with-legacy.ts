// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Logger } from 'pino'

import { buildComparisonReport } from '../modules/migration-compare/diff.js'
import type { ComparisonReport } from '../modules/migration-compare/diff.js'
import { normalizeLegacyDisruption } from '../modules/migration-compare/normalize-legacy.js'
import type { LegacyDisruptionListResponse } from '../modules/migration-compare/normalize-legacy.js'
import { normalizeV1Disruption } from '../modules/migration-compare/normalize-v1.js'
import type { V1DisruptionListResponse } from '../modules/migration-compare/normalize-v1.js'
import type { ComparableDisruption } from '../modules/migration-compare/comparable-disruption.js'

/**
 * Orchestration for `pnpm compare:legacy` — separated from the CLI entrypoint
 * (jobs/compare-with-legacy.ts) for testability, same split as
 * jobs/refresh-weather.ts vs jobs/fetch-weather.ts. Read-only against both
 * APIs — never writes anything.
 */

const PER_PAGE = 100
const MAX_PAGES = 100

export interface CompareWithLegacyParams {
  legacyBase: string
  v1Base: string
  logger: Logger
  fetchFn?: typeof fetch
}

async function fetchAllLegacyDisruptions(
  base: string,
  fetchFn: typeof fetch,
): Promise<ComparableDisruption[]> {
  const all: ComparableDisruption[] = []
  let page = 1
  while (page <= MAX_PAGES) {
    // `limit`, not `per_page` — legacy v2's own query param name. `status=all` is assumed to include
    // both active and deleted rows, matching v1's own `status=all` — the
    // legacy controller's accepted `status` values were not read in this
    // task (no live legacy instance to verify against); confirm against
    // `libs/API/V2/DisruptionsController.php` before a real run.
    const res = await fetchFn(
      `${base}/api/v2/disruptions?page=${page}&limit=${PER_PAGE}&status=all`,
    )
    if (!res.ok) {
      throw new Error(`Legacy API request failed: ${res.status} ${res.statusText}`)
    }
    const body = (await res.json()) as LegacyDisruptionListResponse
    all.push(...body.disruptions.map(normalizeLegacyDisruption))
    if (!body.pagination || body.pagination.current >= body.pagination.last) {
      break
    }
    page++
  }
  return all
}

async function fetchAllV1Disruptions(
  base: string,
  fetchFn: typeof fetch,
): Promise<ComparableDisruption[]> {
  const all: ComparableDisruption[] = []
  let page = 1
  while (page <= MAX_PAGES) {
    const res = await fetchFn(`${base}/v1/disruptions?status=all&page=${page}&per_page=${PER_PAGE}`)
    if (!res.ok) {
      throw new Error(`v1 API request failed: ${res.status} ${res.statusText}`)
    }
    const body = (await res.json()) as V1DisruptionListResponse
    all.push(...body.data.map(normalizeV1Disruption))
    if (page >= body.meta.pagination.total_pages) {
      break
    }
    page++
  }
  return all
}

export async function runCompareWithLegacy(
  params: CompareWithLegacyParams,
): Promise<ComparisonReport> {
  const { legacyBase, v1Base, logger, fetchFn = fetch } = params

  logger.info({ legacyBase, v1Base }, 'fetching legacy and v1 disruption lists')
  const [legacy, v1] = await Promise.all([
    fetchAllLegacyDisruptions(legacyBase, fetchFn),
    fetchAllV1Disruptions(v1Base, fetchFn),
  ])

  const report = buildComparisonReport(legacy, v1)
  logger.info(
    {
      legacyTotal: report.legacyAggregate.total,
      v1Total: report.v1Aggregate.total,
      matched: report.matchedCount,
      unmatchedLegacy: report.unmatchedLegacyCount,
      unmatchedV1: report.unmatchedV1Count,
      fieldDiffs: report.fieldDiffs.length,
    },
    'comparison completed',
  )
  return report
}

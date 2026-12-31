// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import pino from 'pino'
import { describe, expect, it } from 'vitest'

import { runCompareWithLegacy } from '../../src/jobs/run-compare-with-legacy.js'
import { fakeFetch, jsonResponse } from './helpers/fake-fetch.js'
import type { LegacyDisruptionListResponse } from '../../src/modules/migration-compare/normalize-legacy.js'
import type { V1DisruptionListResponse } from '../../src/modules/migration-compare/normalize-v1.js'

/**
 * Proves the full pipeline (fetch both APIs → normalize → match → diff →
 * report) works end-to-end without a live legacy server — canned
 * responses shaped exactly like the real legacy v2/v1 JSON (see
 * modules/migration-compare/README.md). Never run against real legacy
 * data in this task.
 */

const logger = pino({ level: 'silent' })

const legacyPage1: LegacyDisruptionListResponse = {
  disruptions: [
    {
      id: 1,
      title: 'U1 Sperre',
      description: 'text',
      description_html: '<p>text</p>',
      start_time: 1_699_999_980,
      end_time: 1_700_003_580,
      resume_time: null,
      category: 'Störung',
      category_id: 7,
      deleted: false,
      timestamp_deleted: null,
      ids: [1],
      kind: 'disruption',
      lines: ['U1'],
      stations: ['Stephansplatz'],
    },
    {
      id: 2,
      title: 'Only in legacy',
      description: 'text',
      description_html: '<p>text</p>',
      start_time: 1_600_000_000,
      end_time: null,
      resume_time: null,
      category: 'Baustelle',
      category_id: 8,
      deleted: true,
      timestamp_deleted: 1_600_100_000,
      ids: [2],
      kind: 'construction',
      lines: [],
      stations: [],
    },
  ],
  pagination: {
    current: 1,
    first: 1,
    previous: null,
    next: null,
    last: 1,
    total: 2,
    per_page: 100,
  },
}

const v1Page1: V1DisruptionListResponse = {
  data: [
    {
      kind: 'construction', // deliberately different from legacy's 'disruption' — should surface as a fieldDiff
      category: { title: 'Störung' },
      title: 'U1 Sperre',
      status: 'active',
      start_time: '2023-11-14T22:13:00.000Z',
      end_time: '2023-11-14T23:13:00.000Z',
      impacts: [{ line: 'U1' }],
    },
    {
      kind: 'disruption',
      category: { title: 'Sonstiges' },
      title: 'Only in v1',
      status: 'active',
      start_time: '2024-01-01T00:00:00.000Z',
      end_time: null,
      impacts: [],
    },
  ],
  meta: { pagination: { page: 1, per_page: 100, total_items: 2, total_pages: 1 } },
}

describe('runCompareWithLegacy', () => {
  it('fetches both APIs, matches by title+time, and reports aggregate counts + field diffs', async () => {
    const fetchFn = fakeFetch({
      'https://legacy.example/api/v2/disruptions?page=1&limit=100&status=all':
        jsonResponse(legacyPage1),
      'https://v1.example/v1/disruptions?status=all&page=1&per_page=100': jsonResponse(v1Page1),
    })

    const report = await runCompareWithLegacy({
      legacyBase: 'https://legacy.example',
      v1Base: 'https://v1.example',
      logger,
      fetchFn,
    })

    expect(report.legacyAggregate.total).toBe(2)
    expect(report.v1Aggregate.total).toBe(2)
    expect(report.matchedCount).toBe(1)
    expect(report.unmatchedLegacyCount).toBe(1)
    expect(report.unmatchedV1Count).toBe(1)
    expect(report.fieldDiffs).toEqual([
      { title: 'U1 Sperre', field: 'kind', legacy: 'disruption', v1: 'construction' },
    ])
  })

  it('paginates both APIs until each reports its last page', async () => {
    const legacyPage1Multi: LegacyDisruptionListResponse = {
      disruptions: [legacyPage1.disruptions[0]!],
      pagination: { current: 1, first: 1, previous: null, next: 2, last: 2, total: 2, per_page: 1 },
    }
    const legacyPage2: LegacyDisruptionListResponse = {
      disruptions: [legacyPage1.disruptions[1]!],
      pagination: { current: 2, first: 1, previous: 1, next: null, last: 2, total: 2, per_page: 1 },
    }
    const v1Single: V1DisruptionListResponse = {
      data: [],
      meta: { pagination: { page: 1, per_page: 100, total_items: 0, total_pages: 1 } },
    }

    const fetchFn = fakeFetch({
      'https://legacy.example/api/v2/disruptions?page=1&limit=100&status=all':
        jsonResponse(legacyPage1Multi),
      'https://legacy.example/api/v2/disruptions?page=2&limit=100&status=all':
        jsonResponse(legacyPage2),
      'https://v1.example/v1/disruptions?status=all&page=1&per_page=100': jsonResponse(v1Single),
    })

    const report = await runCompareWithLegacy({
      legacyBase: 'https://legacy.example',
      v1Base: 'https://v1.example',
      logger,
      fetchFn,
    })

    expect(report.legacyAggregate.total).toBe(2)
  })
})

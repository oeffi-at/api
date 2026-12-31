// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

const BASE_TIME_SECONDS = Date.UTC(2026, 0, 1, 0, 0, 0) / 1000

export interface DisruptionEntrySpec {
  name: string
  title: string
  description?: string
  /** 3 = "Stoerung Kurz" (default), 1 = "Aufzugsstoerungen" → kind 'elevator' (see domain/kind-classifier.ts). */
  categoryId?: number
  /** Seconds from BASE_TIME_SECONDS — spaced far apart (>1800s) by default so entries never accidentally group. */
  startOffsetSeconds?: number
  /** Omits `time` entirely, mirroring a Wiener-Linien entry with no announced window (real: elevator faults without a repair slot). */
  noTime?: boolean
  /** Absolute `time.start` — overrides startOffsetSeconds. */
  startAt?: Date
  /** Absolute `time.end` — relative offsets from BASE_TIME_SECONDS would always lie in the past. */
  endAt?: Date
  /** Absolute `time.resume` (see endAt). */
  resumeAt?: Date
  relatedLines?: string[]
  /** RBL numbers this message names (see providers/wiener-linien/mapping.ts, ADR-0023) — defaults to none (line-wide). */
  relatedStops?: number[]
  /** Populates `attributes` (reason/location/station/status/towards) — real elevator (categoryId 1) entries always carry this, which is what ends up in disruption_impacts.kind_meta (see providers/wiener-linien/mapping.ts's mapElevatorAttributes). */
  attributes?: {
    reason?: string
    location?: string
    station?: string
    status?: string
    towards?: string
  }
}

/** Categories the importer must be able to resolve — disruptions.category_id is a NOT NULL FK, so every id used by an entry has to be declared in the feed. */
const CATEGORY_TITLES: Record<number, string> = {
  1: 'Aufzugsstoerungen',
  2: 'Stoerung Lang',
  3: 'Stoerung Kurz',
}

/** Builds a trafficInfoList feed body with N entries, each far enough apart in time to never accidentally group (see modules/disruptions/domain/grouping.ts's 1800s window). */
export function buildDisruptionsFeed(entries: DisruptionEntrySpec[]): unknown {
  const usedCategoryIds = [...new Set(entries.map((entry) => entry.categoryId ?? 3))].sort(
    (a, b) => a - b,
  )

  return {
    data: {
      trafficInfoCategoryGroups: [{ id: 1, name: 'stoerunglang' }],
      trafficInfoCategories: usedCategoryIds.map((id) => ({
        id,
        refTrafficInfoCategoryGroupId: 1,
        name: (CATEGORY_TITLES[id] ?? `kategorie-${id}`).toLowerCase().replace(/\s+/g, ''),
        title: CATEGORY_TITLES[id] ?? `Kategorie ${id}`,
      })),
      trafficInfos: entries.map((entry, index) => ({
        name: entry.name,
        title: entry.title,
        description: entry.description ?? 'Beschreibung',
        refTrafficInfoCategoryId: entry.categoryId ?? 3,
        priority: 1,
        owner: 'wienerlinien',
        ...(entry.noTime
          ? {}
          : {
              time: {
                start: (
                  entry.startAt ??
                  new Date(
                    (BASE_TIME_SECONDS + (entry.startOffsetSeconds ?? index * 10_000)) * 1000,
                  )
                ).toISOString(),
                ...(entry.endAt ? { end: entry.endAt.toISOString() } : {}),
                ...(entry.resumeAt ? { resume: entry.resumeAt.toISOString() } : {}),
              },
            }),
        relatedLines: entry.relatedLines ?? ['U1'],
        relatedStops: entry.relatedStops ?? [],
        ...(entry.attributes ? { attributes: entry.attributes } : {}),
      })),
    },
  }
}

export function buildEmptyDisruptionsFeed(): unknown {
  return buildDisruptionsFeed([])
}

export interface NewsEntrySpec {
  name: string
  title: string
  description?: string
  /** 13296 = "Aktuelles" (news display, default) — see domain/category-scope.ts's NEWS_DISPLAY_CATEGORY_ID. */
  categoryId?: number
  startOffsetSeconds?: number
}

/** Builds a newsList feed body with N POIs, each far enough apart in time to never accidentally interact (news entries are never grouped — see mapping.ts's mapNewsFeed). */
export function buildNewsFeed(entries: NewsEntrySpec[]): unknown {
  const usedCategoryIds = [...new Set(entries.map((entry) => entry.categoryId ?? 13296))].sort(
    (a, b) => a - b,
  )

  return {
    data: {
      poiCategoryGroups: [{ id: 100, name: 'aktuelles' }],
      poiCategories: usedCategoryIds.map((id) => ({
        id,
        refPoiCategoryGroupId: 100,
        name: id === 13296 ? 'aktuelles' : `kategorie-${id}`,
        title: id === 13296 ? 'Aktuelles' : `Kategorie ${id}`,
      })),
      pois: entries.map((entry, index) => ({
        name: entry.name,
        title: entry.title,
        description: entry.description ?? 'Beschreibung',
        refPoiCategoryId: entry.categoryId ?? 13296,
        time: {
          start: new Date(
            (BASE_TIME_SECONDS + (entry.startOffsetSeconds ?? index * 10_000)) * 1000,
          ).toISOString(),
        },
        relatedLines: [],
        relatedStops: [],
      })),
    },
  }
}

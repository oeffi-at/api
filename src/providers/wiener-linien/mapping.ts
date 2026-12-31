// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type {
  ElevatorAttributes,
  RawDisruptionFeedEntry,
  RawFeedBatch,
} from '../../modules/disruptions/provider.js'
import { canonicalWlLineName } from './line-name.js'

/**
 * Maps validated Wiener Linien feed JSON (already passed through
 * modules/disruptions/domain/feed-validator.ts) into the canonical
 * RawFeedBatch/RawDisruptionFeedEntry shape (modules/disruptions/
 * provider.ts) — the "Provider-Adapter übersetzt externe Daten in ein
 * internes ... Modell" step. Fields beyond what the validator checks
 * (name/title presence) are read defensively, mirroring legacy's `??`
 * null-coalescing throughout import_disruptions.php / import_news.php.
 *
 * The validator only guarantees *structure*; it does not guarantee every
 * optional field has the type these interfaces assume, so all field
 * access below stays defensive (typeof checks, `??` fallbacks) even
 * though this file assumes the WlXxxRaw interfaces for readability.
 */

interface WlTrafficInfoCategoryGroupRaw {
  id: number
  name: string
}

interface WlTrafficInfoCategoryRaw {
  id: number
  refTrafficInfoCategoryGroupId?: number | null
  name: string
  title: string
}

interface WlTimeRaw {
  start?: string
  end?: string
  resume?: string
}

interface WlAttributesRaw {
  reason?: string
  location?: string
  station?: string
  status?: string
  towards?: string
  ausVon?: string
  ausBis?: string
  relatedLines?: string[]
}

interface WlTrafficInfoRaw {
  name: string
  title: string
  description?: string
  refTrafficInfoCategoryId: number
  priority?: number | null
  owner?: string | null
  time?: WlTimeRaw
  relatedLines?: string[]
  /**
   * RBL numbers (the same stop/platform identity `monitor_platforms.rbl`
   * already uses, see docs/adr/0013-monitor-stop-identity.md) of the
   * specific stop(s) this message names — live-verified against
   * `ogd_realtime/trafficInfoList` as a JSON number array, not strings.
   */
  relatedStops?: number[]
  attributes?: WlAttributesRaw
}

interface WlDisruptionsFeedRaw {
  data: {
    trafficInfoCategoryGroups: WlTrafficInfoCategoryGroupRaw[]
    trafficInfoCategories: WlTrafficInfoCategoryRaw[]
    trafficInfos: WlTrafficInfoRaw[]
  }
}

interface WlPoiCategoryGroupRaw {
  id: number
  name: string
}

interface WlPoiCategoryRaw {
  id: number
  refPoiCategoryGroupId?: number | null
  name: string
  title: string
}

interface WlPoiRaw {
  name: string
  title: string
  description?: string
  refPoiCategoryId?: number
  time?: WlTimeRaw
  relatedLines?: string[]
  /** Same RBL-number shape as WlTrafficInfoRaw.relatedStops — see there. */
  relatedStops?: number[]
  attributes?: WlAttributesRaw
}

interface WlNewsFeedRaw {
  data: {
    poiCategoryGroups?: WlPoiCategoryGroupRaw[]
    poiCategories?: WlPoiCategoryRaw[]
    pois: WlPoiRaw[]
  }
}

/** The synthetic "aufzugsservice" category. */
const ELEVATOR_SERVICE_CATEGORY_ID = -1
/** "Störung Lang" — see the skip rule in mapDisruptionsFeed below. */
const LONG_DISRUPTION_CATEGORY_ID = 2

/**
 * Test messages Wiener Linien publish in the live feed („72: Dies ist eine
 * Testmeldung“, „E4: Testfall“, „Badner Bahn: Testfall“ — together with one untitled entry 10 in six months,
 * Bericht „Einzelanalyse 6 Monate“ vom 2026-12-04). The whole title after the
 * line prefix must be the test phrase, so a real message mentioning a test
 * is kept.
 */
const TEST_MESSAGE_TITLE = /^(?:[^:]*:\s*)?(?:dies ist eine testmeldung|testmeldung|testfall)\.?$/iu

/** Whether an entry is not imported: a test message, or one without any title. */
export function isUnusableEntry(title: string | undefined): boolean {
  const trimmed = (title ?? '').replace(/\s+/g, ' ').trim()
  return trimmed === '' || TEST_MESSAGE_TITLE.test(trimmed)
}

function parseIsoTimeSeconds(value: string | undefined): number | null {
  if (!value) {
    return null
  }
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000)
}

const GERMAN_DATE_TIME_PATTERN = /^(\d{1,2})\.(\d{1,2})\.(\d{4})\s+(\d{1,2}):(\d{2})$/

/**
 * Parses Wiener Linien newsList's "d.m.Y H:i" elevator-window timestamps
 * (e.g. "06.08.2026 14:30"), produced only by the aufzugsservice
 * (category -1) branch of legacy's import_news.php process_pois(). Legacy
 * parses this via PHP's DateTime::createFromFormat() under the server's
 * configured timezone (Europe/Vienna for this system).
 *
 * This re-implementation treats the wall-clock value as UTC rather than
 * resolving the real Europe/Vienna offset — a documented simplification,
 * not verified against a live feed sample in this phase. A skew of up to
 * a couple of hours is possible right around a DST transition; low
 * stakes for elevator maintenance-window display data. Revisit if this
 * turns out to matter once verified against a real feed.
 */
function parseGermanDateTimeSeconds(value: string | undefined): number | null {
  if (!value) {
    return null
  }
  const match = GERMAN_DATE_TIME_PATTERN.exec(value)
  if (!match) {
    return null
  }
  const [, day, month, year, hour, minute] = match
  const ms = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute))
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000)
}

function mapElevatorAttributes(attrs: WlAttributesRaw | undefined): ElevatorAttributes | null {
  if (!attrs) {
    return null
  }
  return {
    reason: attrs.reason ?? null,
    location: attrs.location ?? null,
    station: attrs.station ?? null,
    status: attrs.status ?? null,
    towards: attrs.towards ?? null,
  }
}

/** Maps the trafficInfoList feed (WL_DISRUPTIONS_FEED_URL / source "wl_traffic"). */
export function mapDisruptionsFeed(raw: unknown): RawFeedBatch {
  const data = raw as WlDisruptionsFeedRaw

  const categoryGroups = data.data.trafficInfoCategoryGroups.map((group) => ({
    id: group.id,
    name: group.name,
  }))
  const categories = data.data.trafficInfoCategories.map((category) => ({
    id: category.id,
    groupId: category.refTrafficInfoCategoryGroupId ?? null,
    name: category.name,
    title: category.title,
  }))

  const entries: RawDisruptionFeedEntry[] = []
  for (const info of data.data.trafficInfos) {
    const resumeTimeSeconds = parseIsoTimeSeconds(info.time?.resume)

    // "Störung Lang" (category 2) without a resume time is a long-term
    // construction closure — it arrives redundantly via the newsList feed
    // too (category 13296); only import the newsList version (see
    // import_disruptions.php's process_traffic_infos()).
    if (
      info.refTrafficInfoCategoryId === LONG_DISRUPTION_CATEGORY_ID &&
      resumeTimeSeconds === null
    ) {
      continue
    }
    if (isUnusableEntry(info.title)) {
      continue
    }

    entries.push({
      source: info,
      externalId: info.name,
      title: info.title,
      descriptionHtml: info.description ?? '',
      categoryId: info.refTrafficInfoCategoryId,
      startTimeSeconds: parseIsoTimeSeconds(info.time?.start),
      endTimeSeconds: parseIsoTimeSeconds(info.time?.end),
      resumeTimeSeconds,
      relatedLineNames: (info.relatedLines ?? []).map(canonicalWlLineName),
      elevatorAttributes: mapElevatorAttributes(info.attributes),
      providerMeta: {
        priority: info.priority ?? null,
        owner: info.owner ?? null,
        relatedStops: info.relatedStops ?? [],
      },
    })
  }

  // Grouping/dedup applies to the disruptions feed (mirrors legacy's
  // merge_traffic_infos.php, which runs over this feed's imported rows).
  return { categoryGroups, categories, entries, applyGrouping: true }
}

/** Maps the newsList feed (WL_NEWS_FEED_URL / source "wl_news"): news items + elevator outages. */
export function mapNewsFeed(raw: unknown): RawFeedBatch {
  const data = raw as WlNewsFeedRaw

  const categoryGroups = (data.data.poiCategoryGroups ?? []).map((group) => ({
    id: group.id,
    name: group.name,
  }))
  const categories = (data.data.poiCategories ?? []).map((category) => ({
    id: category.id,
    groupId: category.refPoiCategoryGroupId ?? null,
    name: category.name,
    title: category.title,
  }))

  const entries: RawDisruptionFeedEntry[] = []
  for (const poi of data.data.pois) {
    // Our canonical schema requires a resolvable category (categories.id
    // is a NOT NULL foreign key) — stricter than legacy's null-tolerant
    // `$category_id = $poi->refPoiCategoryId ?? null`, a deliberate,
    // documented improvement (v1 explicitly allows not carrying over historically-loose structures).
    if (typeof poi.refPoiCategoryId !== 'number') {
      continue
    }
    if (isUnusableEntry(poi.title)) {
      continue
    }
    const categoryId = poi.refPoiCategoryId
    const isElevator = categoryId === ELEVATOR_SERVICE_CATEGORY_ID

    entries.push({
      source: poi,
      externalId: poi.name,
      title: poi.title,
      descriptionHtml: poi.description ?? '',
      categoryId,
      // aufzugsservice (-1) sources its window from attributes.ausVon/
      // ausBis instead of `time.start/end` (which it doesn't have) —
      // mirrors legacy's branching in process_pois().
      startTimeSeconds: isElevator
        ? parseGermanDateTimeSeconds(poi.attributes?.ausVon)
        : parseIsoTimeSeconds(poi.time?.start),
      endTimeSeconds: isElevator
        ? parseGermanDateTimeSeconds(poi.attributes?.ausBis)
        : parseIsoTimeSeconds(poi.time?.end),
      // newsList entries never carry a resume time (legacy always writes
      // resume_time = NULL for this feed).
      resumeTimeSeconds: null,
      relatedLineNames: (isElevator
        ? (poi.attributes?.relatedLines ?? [])
        : (poi.relatedLines ?? [])
      ).map(canonicalWlLineName),
      elevatorAttributes: isElevator ? mapElevatorAttributes(poi.attributes) : null,
      // Live-verified against ogd_realtime/newsList: `relatedStops` (RBLs,
      // see mapDisruptionsFeed above and ADR-0023) is a real, commonly
      // populated top-level field here too — for both elevator and
      // regular "aktuelles" entries alike (76 of 88 non-elevator POIs in
      // one live sample) — but was previously dropped entirely
      // (`providerMeta: {}`), permanently misclassifying these
      // stop-specific items as line-wide in
      // GET /v1/monitor/stations/{id}/disruptions.
      providerMeta: { relatedStops: poi.relatedStops ?? [] },
    })
  }

  // News/elevator entries are never grouped/deduped with each other —
  // each is always its own atomic Disruption (mirrors legacy's exclusion
  // of categories 13296/-1 from merge_traffic_infos.php's merge algorithm).
  return { categoryGroups, categories, entries, applyGrouping: false }
}

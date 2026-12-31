// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * DisruptionProvider capability (docs/ARCHITECTURE.md §4,
 * docs/PROJECT_GUIDE.md §4). Defined here, in the
 * consuming module, not under providers/* — dependency inversion: modules/*
 * stays the stable core, providers/* stays swappable (ADR-0002 point 2:
 * "Provider-Capability-Interfaces gehören dem konsumierenden Modul").
 *
 * Deliberately minimal: fetching raw feed data is the only thing every
 * disruption source truly has in common. Feed-shape validation (see
 * modules/disruptions/domain/feed-validator.ts) and mapping into
 * RawDisruptionFeedEntry below are provider-specific and live in
 * providers/<name>/ instead, called directly by that provider's own job
 * files — putting them on this shared interface would force every future
 * provider (e.g. an XML-based ÖBB feed) through a JSON-shaped mold that
 * doesn't fit.
 */
export interface DisruptionProvider {
  readonly providerId: string
  /**
   * Distinct source identifiers this provider can fetch (e.g.
   * ['wl_traffic', 'wl_news'] for Wiener Linien) — matches
   * ImportRun.source / SourceStatus.source granularity.
   */
  readonly sources: readonly string[]
  fetchRawFeed(source: string): Promise<unknown>
}

/**
 * Canonical, provider-agnostic shape a provider adapter must translate its
 * raw feed entries into before normalization (see modules/disruptions'
 * normalizer, next in this phase) — the "Provider-Adapter übersetzt
 * externe Daten in ein internes ... Modell" step (docs/ARCHITECTURE.md
 * §1). Provider-raw fields with no canonical column
 * (Wiener Linien's `priority`/`owner`) travel in `providerMeta` (ADR-0005's
 * escape hatch), never as ad-hoc top-level fields here.
 *
 * Category metadata (name/title/is_news) is deliberately NOT duplicated
 * per entry — it's carried once per feed batch (see RawFeedBatch) and
 * resolved via `categoryId` downstream, avoiding a denormalized copy that
 * could drift from the batch-level category list.
 */
export interface RawDisruptionFeedEntry {
  /** The provider's own stable identifier for this entry (e.g. Wiener Linien's `name`). */
  externalId: string
  title: string
  /** Raw feed HTML — sanitized later by the normalizer, never trusted as-is. */
  descriptionHtml: string
  categoryId: number
  startTimeSeconds: number | null
  endTimeSeconds: number | null
  resumeTimeSeconds: number | null
  relatedLineNames: string[]
  elevatorAttributes: ElevatorAttributes | null
  /** Non-canonical, provider-raw fields (e.g. WL's priority/owner) — see ADR-0005. Stored verbatim in Disruption.provider_meta. */
  providerMeta: Record<string, unknown>
  /**
   * The unchanged feed object this entry was mapped from (ADR-0052). Stored
   * with every new version in disruption_versions.raw for diagnosis; never
   * part of the public API. Absent for entries built from stored data
   * (repairs, splits).
   */
  source?: unknown
}

export interface ElevatorAttributes {
  reason: string | null
  location: string | null
  station: string | null
  status: string | null
  towards: string | null
}

export interface RawFeedCategoryGroup {
  id: number
  name: string
}

export interface RawFeedCategory {
  id: number
  groupId: number | null
  name: string
  title: string
}

export interface RawFeedBatch {
  categoryGroups: RawFeedCategoryGroup[]
  categories: RawFeedCategory[]
  entries: RawDisruptionFeedEntry[]
  /**
   * Whether entries in this batch should go through grouping/dedup
   * (modules/disruptions/domain/grouping.ts) or are always their own
   * atomic Disruption 1:1 — mirrors legacy's exclusion of news/elevator
   * categories (13296, -1) from merge_traffic_infos.php's merge algorithm.
   */
  applyGrouping: boolean
}

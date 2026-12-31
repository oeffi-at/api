// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { ColumnType, Generated } from 'kysely'

/**
 * Kysely schema interface. Phase 2 (Wiener-Linien-Vertical-Slice) introduces
 * the first real domain tables, implementing the canonical model from
 * docs/ARCHITECTURE.md §2. Kysely's own migration-tracking tables are
 * managed internally by the Migrator and never appear here.
 *
 * jsonb columns (provider_meta, kind_meta) are `ColumnType<unknown, string,
 * string>` — asymmetric on purpose, mirroring Timestamp/GeneratedTimestamp
 * below. The `pg` driver does NOT auto-serialize a JS object into jsonb on
 * insert (the repository layer must call JSON.stringify() itself, see
 * disruptions-repository.ts), but it DOES auto-*de*serialize jsonb columns
 * back into plain JS objects on select — this is asymmetric, not
 * symmetric, and previously caused a real production crash
 * (`JSON.parse()` on an already-parsed object throws "[object Object]" is
 * not valid JSON, see ADR history). `unknown` on the select side forces
 * every read site to consciously cast to a domain type instead of
 * re-parsing (see ADR-0005's provider_meta policy: never part of the
 * typed public API contract).
 */

type Timestamp = ColumnType<Date, Date | string, Date | string>
// Deliberately not `Generated<Timestamp>`: wrapping an already-ColumnType
// alias in Kysely's Generated<> breaks its insert-type inference (it does
// not flatten Generated<ColumnType<...>> the way it does Generated<string>
// etc.) — the idiomatic fix is a second ColumnType with `| undefined`
// baked into its own insert parameter instead.
type GeneratedTimestamp = ColumnType<Date, Date | string | undefined, Date | string>
// Same reasoning as GeneratedTimestamp above, applied to provider_meta
// (NOT NULL DEFAULT '{}'::jsonb — insert is optional, not `Generated<...>`).
type GeneratedJsonbColumn = ColumnType<unknown, string | undefined, string>
// `pg` returns bigint/int8 columns as strings by default (avoids silent
// precision loss for values beyond JS's safe integer range) — asymmetric
// like the two above, since we only ever *write* a plain JS number here.
// Deliberately NOT a global `pg.types.setTypeParser` override: that would
// silently change every other bigint column in the schema (e.g. id
// columns), which broke an unrelated disruptions test when tried. Read
// sites must parse the string themselves (see monitor-repository.ts).
type BigintAsString = ColumnType<string | null, number | null, number | null>

export interface ProvidersTable {
  id: string
  display_name: string
  kind: 'transit_provider' | 'weather_provider'
  capabilities: string[]
  active: Generated<boolean>
}

export interface OperatorsTable {
  id: Generated<number>
  slug: string
  name: string
  provider_id: string
  active: Generated<boolean>
}

export interface ModesTable {
  id: Generated<number>
  slug: string
  label_de: string
  label_en: string | null
  color_default: string | null
  sort_order: number
  /** WL-internal auto-classification regex source — never exposed via the API. */
  wl_name_pattern: string | null
}

export interface CategoryGroupsTable {
  /** Sourced directly from the Wiener Linien feed's own numeric group id. */
  id: number
  name: string
}

export interface CategoriesTable {
  /** Sourced directly from the feed's own numeric category id (incl. the synthetic -1 "aufzugsservice" category). */
  id: number
  group_id: number | null
  name: string
  title: string
  short_name: string | null
  is_news: Generated<boolean>
}

export interface LinesTable {
  id: Generated<number>
  operator_id: number
  mode_id: number | null
  name: string
  color: string | null
  /** False until Phase 5's static-data import runs and marks a line no longer present in the source as retired (/v1/lines?deleted). */
  deleted: Generated<boolean>
  /**
   * MultiLineString network geometry (EPSG:4326), Phase 5 module 3. Raw
   * GeoJSON text at the Kysely boundary (never a parsed type) — always
   * written/read via ST_GeomFromGeoJSON/ST_AsGeoJSON, same "opaque string,
   * converted at the boundary" convention as provider_meta/kind_meta
   * above. Null for lines with no static geometry yet (e.g. ÖBB, or a
   * newly auto-vivified real-time-only line before the next static
   * import run).
   */
  geom: string | null
}

export type DisruptionKind = 'disruption' | 'construction' | 'elevator'
export type DisruptionStatus = 'active' | 'deleted'

export interface DisruptionsTable {
  id: Generated<number>
  public_id: string
  provider_id: string
  operator_id: number
  category_id: number
  kind: DisruptionKind
  classifier_version: number
  is_news: boolean
  is_stop_change: boolean
  status: Generated<DisruptionStatus>
  title: string
  description: string
  description_html: string
  start_time: Timestamp | null
  end_time: Timestamp | null
  resume_time: Timestamp | null
  first_seen_at: GeneratedTimestamp
  last_changed_at: GeneratedTimestamp
  deleted_at: Timestamp | null
  /** Gates DisruptionVersion creation — see modules/disruptions/domain/content-hash.ts. */
  content_hash: string
  /** Drives grouping/dedup matching on subsequent imports — see modules/disruptions/domain/grouping.ts. */
  grouping_key: string
  /** Written as a JSON string, read back already-parsed (see module doc above) — provider-raw fields (e.g. WL priority/owner), never part of the public API contract (ADR-0005). */
  provider_meta: GeneratedJsonbColumn
  /** Running total, never decremented — see modules/disruptions/confirmations-repository.ts / ADR-0012. */
  confirmation_count: Generated<number>
  /** ADR-0047: the incident this message belongs to; null unless it shares one with another message. */
  incident_id: ColumnType<number | null, number | null | undefined, number | null>
  /** Unused, always false; the column stays because its migration is already applied. */
  incident_locked: Generated<boolean>
}

/** ADR-0050: texts marked by hand as a campaign — see modules/disruptions/domain/campaign.ts. */
export interface CampaignTitlesTable {
  provider_id: string
  title_key: string
  title: string
  marked_at: GeneratedTimestamp
}

/** ADR-0047: several messages of one event — see modules/disruptions/domain/incidents.ts. */
export interface IncidentsTable {
  id: Generated<number>
  public_id: string
  provider_id: string
  /** Title without line prefix, e.g. "Polizeieinsatz". */
  title: string
  start_time: Timestamp
  created_at: GeneratedTimestamp
}

/** Short-lived dedup rows for POST /v1/disruptions/{id}/confirmations — never a permanent per-user log, see ADR-0012. */
export interface DisruptionConfirmationsTable {
  disruption_id: number
  /** sha256(ip), never the raw IP — see confirmations-repository.ts. */
  client_hash: string
  confirmed_at: GeneratedTimestamp
}

export type LocationPrecision = 'stop' | 'line' | 'coordinates' | 'area' | 'unknown'

export interface DisruptionImpactsTable {
  id: Generated<number>
  disruption_id: number
  /** Null for stop-only or unresolved impacts. Populated for the WL vertical slice (line-name based). */
  line_id: number | null
  precision: LocationPrecision
  sort_order: Generated<number>
  /** Written as a JSON string or null, read back already-parsed (or null) — e.g. elevator reason/location/towards fields (ADR-0002 §3 non-canonical kind-specific data). */
  kind_meta: ColumnType<unknown, string | null, string | null>
}

export interface DisruptionVersionsTable {
  id: Generated<number>
  disruption_id: number
  version_no: number
  content_hash: string
  valid_from: GeneratedTimestamp
  valid_to: Timestamp | null
  title: string
  description: string
  description_html: string
  status: DisruptionStatus
  start_time: Timestamp | null
  end_time: Timestamp | null
  resume_time: Timestamp | null
  import_run_id: number | null
  /** ADR-0052: the unchanged feed object of this version; null for older versions, repairs and pruned rows. Never in the public API. */
  raw: ColumnType<unknown, string | null | undefined, string | null>
}

export interface ExternalReferencesTable {
  id: Generated<number>
  /** e.g. 'disruption' — kept as a plain string rather than a union so future entity types (lines, stops) need no migration. */
  entity_type: string
  entity_id: number
  provider_id: string
  external_id: string
  first_seen_at: GeneratedTimestamp
  last_seen_at: GeneratedTimestamp
  /** This member's own last-seen computeGroupingKey result — null only for rows written before migration 20260917110000. See domain/group-split.ts. */
  grouping_key: string | null
  /** Set once this mapping is superseded by a fresh Disruption for the same external_id (ADR-0024) — the row stays, only `retired_at` changes. Exactly one row per (entity_type, provider_id, external_id) may have this null at a time (see migration 20260919120000's partial unique index). See domain/external-id-continuity.ts. */
  retired_at: Timestamp | null
}

/**
 * ADR-0035: one grouped Disruption member's own, unaggregated lifecycle
 * state — a 1:1 extension of external_references (see migration
 * 20260927130000). A missing row means "unknown", never "ended".
 */
export interface DisruptionMemberStateTable {
  external_reference_id: number
  start_time: Timestamp | null
  end_time: Timestamp | null
  resume_time: Timestamp | null
  /** Still part of the current event as of the last accepted snapshot(s) — see domain/member-lifecycle.ts#planMemberPresence. */
  is_present: Generated<boolean>
  /** First accepted snapshot this member was missing from (pending); a second accepted one makes it absent. */
  missing_since_at: Timestamp | null
  last_seen_import_run_id: number | null
  updated_at: GeneratedTimestamp
  /** ADR-0037: this member's own last title — the event-identity check compares against it. `null` = unknown. */
  title: string | null
  description: string | null
  line_names: string[] | null
}

export interface DisruptionMediaTable {
  id: Generated<number>
  disruption_id: number
  filename: string
  source_url: string
  /** Null only for pre-existing rows from before this column existed, whose file is already unrecoverable — see migration 20260917100000. */
  bytes: Buffer | null
  content_type: string | null
}

/** ADR-0007's redirect mechanism (Phase 3) — see modules/disruptions/redirects-repository.ts. */
export interface DisruptionRedirectsTable {
  id: Generated<number>
  legacy_id: string
  disruption_id: number
  created_at: GeneratedTimestamp
}

export type ImportRunStatus = 'running' | 'success' | 'stale' | 'error'

export interface ImportRunsTable {
  id: Generated<number>
  provider_id: string
  source: string
  started_at: Timestamp
  finished_at: Timestamp | null
  status: ImportRunStatus
  records_read: Generated<number>
  records_created: Generated<number>
  records_changed: Generated<number>
  records_unchanged: Generated<number>
  records_skipped: Generated<number>
  validation_errors: Generated<number>
  technical_errors: Generated<number>
  triggered_by: Generated<string>
  message: string | null
}

export type SourceStatusValue = 'ok' | 'stale' | 'error'

export interface SourceStatusTable {
  source: string
  status: SourceStatusValue
  last_success_at: Timestamp | null
  last_attempt_at: Timestamp | null
  message: string | null
  updated_at: GeneratedTimestamp
  provider_id: string | null
}

/**
 * Dormant, verbatim legacy platform (RBL) fan-out archive — see the
 * migration's doc comment
 * (20260816150000_legacy_platform_archive.ts) and
 * modules/disruptions/legacy-migration/. No FK to a `wl_platform` table
 * (not migrated); `wl_platform_id` is the raw legacy id, uninterpreted
 * until Phase 5.
 */
export interface LegacyDisruptionPlatformsTable {
  disruption_id: number
  wl_platform_id: number
}

export type WeatherStatusValue = 'ok' | 'stale' | 'error'

/** Phase 5, module 2 (GeoSphere-Wetter) — one row per station, no history. */
export interface WeatherCacheTable {
  station: string
  temperature_c: number | null
  observed_at: Timestamp | null
  fetched_at: GeneratedTimestamp
  status: WeatherStatusValue
  message: string | null
}

/** Phase 5, module 3 (PostGIS und Karte). One row per static-data stop; `deleted` marks retirement, never a hard delete (a real-time disruption's historical impact may still reference it). */
export interface StopsTable {
  id: Generated<number>
  /** The source's own id (WFS OBJECTID) — not stable across upstream dataset reloads, so stop identity is resolved by coordinate first (see modules/stops/stop-reconciliation.ts); never the name (not guaranteed unique). A row parked on a `__vacated__:<id>` sentinel released its id to another row in the same run and is retired alongside it. */
  external_id: string
  name: string
  short_name: string | null
  /** Point geometry (EPSG:4326) — same raw-string-at-the-Kysely-boundary convention as lines.geom above. */
  geom: string
  deleted: Generated<boolean>
}

export interface StopLinesTable {
  stop_id: number
  line_id: number
}

/**
 * Singleton table (see the migration's `CHECK (id)`) — the current map
 * GeoJSON's content-hash revision, computed once per successful static
 * import (never per request). Drives GET /v1/map's ETag and GET
 * /v1/context's `map_revision`.
 */
export interface MapStateTable {
  id: Generated<boolean>
  revision: string
  updated_at: GeneratedTimestamp
}

/**
 * "Spätere Phasen" — Abfahrtsmonitor. `id` is Wiener Linien's own DIVA
 * (haltestellen.csv, the current source per ADR-0033) — a third
 * stop-identity system, distinct from both `stops.external_id` (WFS
 * OBJECTID, Phase 5 module 3) and `monitor_platforms.id` below — see
 * docs/adr/0013-monitor-stop-identity.md.
 */
export interface MonitorStationsTable {
  id: number
  diva: number
  name: string
  municipality: string
  lat: number
  lon: number
  deleted: Generated<boolean>
  /** Administrative override, deliberately untouched by source imports. */
  manually_hidden: Generated<boolean>
  /** Who owns the row (ADR-0057): `wiener_linien` today, `mvo` from Task 4c. */
  source: Generated<string>
  /** Austrian DHID (`at:46:3040`), filled from the MVO station register. */
  dhid: string | null
}

/** The nine federal states (ADR-0057); `dhid_prefix` like `at:46`. */
export interface RegionsTable {
  slug: string
  name: string
  dhid_prefix: string
}

/** Imported version per MVO data set (ADR-0057, Task 4c). */
export interface MvoDataSetVersionsTable {
  data_set_id: string
  year: string
  version_id: string
  version_created: Timestamp
  station_count: Generated<number>
  imported_at: GeneratedTimestamp
}

/** n:m — a station can belong to several regions (ADR-0057). */
export interface StationRegionsTable {
  station_id: number
  region: string
}

export interface MonitorStationLegacyIdsTable {
  legacy_id: number
  diva: number
}

/**
 * One row per route-pattern occurrence — `rbl` is the id Wiener Linien's
 * real-time monitor API needs, sourced from haltepunkte.csv's StopID since
 * ADR-0033 (same numbering space as the legacy RBL). `line_name` is
 * denormalized at import time from linien.csv's LineID — no separate
 * persisted lines table for this (see the migration's doc comment).
 * `wl_line_id` is that same LineID (fahrwegverlaeufe.csv), persisted since
 * 20260916120000_monitor_platform_wl_line_id.ts to distinguish real route
 * variants sharing one line_name (see docs/adr/0025-monitor-line-route.md)
 * — nullable only for rows that predate that migration, read back as a
 * string (`BigintAsString`) since it's a `bigint` column.
 *
 * `id` is `Generated`: the current source (ADR-0033) has no single-column
 * natural key for "one platform assignment" the way the old `steige.csv`'s
 * STEIG_ID was, so it's a DB identity column
 * (20260919130000_monitor_platforms_stop_identity.ts) — the real business
 * key for upserts is `(pattern_id, rbl, wl_line_id, direction, sort_order)`.
 */
export interface MonitorPlatformsTable {
  id: Generated<number>
  station_id: number
  rbl: number
  line_name: string
  direction: string
  sort_order: number
  platform_label: string | null
  wl_line_id: BigintAsString
  /** fahrwegverlaeufe.csv PatternID; null only on rows imported from the legacy feed. */
  pattern_id: string | null
  lat: number
  lon: number
  deleted: Generated<boolean>
}

/** One row per alert key (e.g. `source:wl_traffic`) — the cross-process cooldown for operational e-mails (ADR-0022). No history: this is state, not a log. */
export interface NotificationStateTable {
  key: string
  last_sent_at: Date
  /** Content fingerprint of the last mail sent for this key — a changed signature bypasses the cooldown. */
  last_signature: string
}

export type EditorialNoticeScope = 'global' | 'line' | 'station' | 'disruption'

export interface EditorialNoticesTable {
  id: Generated<number>
  scope_type: EditorialNoticeScope
  scope_id: string | null
  title: string | null
  text: string
  text_html: string
  enabled: Generated<boolean>
  valid_from: Timestamp | null
  valid_until: Timestamp | null
  created_at: GeneratedTimestamp
  updated_at: GeneratedTimestamp
}

export type TranslationFormatValue = 'text' | 'html'
export type TranslationReviewStatus = 'machine' | 'human_reviewed' | 'human_edited'
export type TranslationQualityStatus = 'active' | 'flagged' | 'suppressed'

/** Global translation cache (ADR-0034) — enrichment only, never read by the import path. */
export interface TranslationCacheTable {
  id: Generated<number>
  /** The translation vendor (e.g. 'azure-ai-translator') — not the transit provider. */
  translation_provider: string
  policy_version: number
  source_language: string
  target_language: string
  format: TranslationFormatValue
  /** sha256 of the normalized source text — see modules/translations/domain/source-hash.ts, never disruptions.content_hash. */
  source_hash: string
  source_text: string
  /** What is served — for `html`, the final re-sanitized markup. */
  translated_text: string
  /** The provider's own (validated) output, kept unchanged on a human edit. */
  machine_translated_text: string
  review_status: Generated<TranslationReviewStatus>
  quality_status: Generated<TranslationQualityStatus>
  quality_note: string | null
  source_char_count: number
  generated_at: GeneratedTimestamp
  reviewed_at: Timestamp | null
  quality_changed_at: Timestamp | null
  created_at: GeneratedTimestamp
  updated_at: GeneratedTimestamp
}

/** The persisted "only new data" boundary (ADR-0034) — one immutable row per target language. */
export interface TranslationWatermarksTable {
  target_language: string
  /** bigint — returned as a string by `pg`. */
  first_eligible_version_id: ColumnType<string, number, never>
  activated_at: GeneratedTimestamp
}

export interface TranslationFailuresTable {
  source_language: string
  target_language: string
  format: TranslationFormatValue
  source_hash: string
  failure_count: Generated<number>
  last_failed_at: GeneratedTimestamp
  last_reason: string
}

export interface TranslationUsageTable {
  usage_date: ColumnType<Date, string, string>
  translation_provider: string
  /** bigint — returned as a string by `pg`. */
  chars_sent: ColumnType<string, number | undefined, number>
  requests: Generated<number>
}

/** ADR-0055: one complete import of a GTFS feed; children cascade with it. */
export interface TimetableFeedVersionsTable {
  id: Generated<number>
  feed_key: string
  created_at: GeneratedTimestamp
  source_url: string
  etag: string | null
  last_modified: string | null
  /** `date` columns: `pg` returns a Date in the process time zone, so read sites select them `::text`. */
  valid_from: ColumnType<Date | string | null, string | null, string | null>
  valid_to: ColumnType<Date | string | null, string | null, string | null>
  trip_count: number
  pattern_count: number
  stop_count: number
  linked_stop_count: Generated<number>
}

export interface TimetableFeedsTable {
  feed_key: string
  provider_id: string
  active_version_id: number | null
  last_checked_at: Timestamp | null
}

export interface TimetableRoutesTable {
  version_id: number
  route_id: string
  agency_id: string
  short_name: string
  long_name: string
  route_type: number
}

export interface TimetableStopsTable {
  version_id: number
  stop_id: string
  name: string
  /** Name of the parent station (or the stop itself) — used for `via`. */
  station_name: string
  lat: number
  lon: number
  location_type: number
  parent_station: string | null
  /** Track/platform as printed on site (ÖBB: Gleis). */
  platform_code: string | null
}

export interface TimetablePatternStopsTable {
  version_id: number
  pattern_id: number
  seq: number
  stop_id: string
  arrival_offset: number
  departure_offset: number
  pickup_type: number
  drop_off_type: number
  is_last: boolean
}

export interface TimetableTripsTable {
  version_id: number
  trip_id: string
  route_id: string
  service_id: string
  pattern_id: number
  start_seconds: number
  headsign: string | null
  short_name: string | null
  direction_id: number | null
}

export interface TimetableServicesTable {
  version_id: number
  service_id: string
  weekdays: number
  start_date: ColumnType<Date | string, string, string>
  end_date: ColumnType<Date | string, string, string>
}

export interface TimetableServiceDatesTable {
  version_id: number
  service_id: string
  date: ColumnType<Date | string, string, string>
  exception_type: number
}

export interface TimetableStopLinksTable {
  version_id: number
  stop_id: string
  station_id: number
  platform_id: number | null
  method: string
  distance_m: number | null
}

export interface DB {
  providers: ProvidersTable
  operators: OperatorsTable
  modes: ModesTable
  category_groups: CategoryGroupsTable
  categories: CategoriesTable
  lines: LinesTable
  disruptions: DisruptionsTable
  incidents: IncidentsTable
  campaign_titles: CampaignTitlesTable
  disruption_confirmations: DisruptionConfirmationsTable
  disruption_impacts: DisruptionImpactsTable
  disruption_versions: DisruptionVersionsTable
  external_references: ExternalReferencesTable
  disruption_member_state: DisruptionMemberStateTable
  disruption_media: DisruptionMediaTable
  disruption_redirects: DisruptionRedirectsTable
  import_runs: ImportRunsTable
  source_status: SourceStatusTable
  legacy_disruption_platforms: LegacyDisruptionPlatformsTable
  weather_cache: WeatherCacheTable
  stops: StopsTable
  stop_lines: StopLinesTable
  map_state: MapStateTable
  monitor_stations: MonitorStationsTable
  monitor_station_legacy_ids: MonitorStationLegacyIdsTable
  regions: RegionsTable
  station_regions: StationRegionsTable
  mvo_data_set_versions: MvoDataSetVersionsTable
  monitor_platforms: MonitorPlatformsTable
  notification_state: NotificationStateTable
  editorial_notices: EditorialNoticesTable
  translation_cache: TranslationCacheTable
  translation_watermarks: TranslationWatermarksTable
  translation_failures: TranslationFailuresTable
  translation_usage: TranslationUsageTable
  timetable_feeds: TimetableFeedsTable
  timetable_feed_versions: TimetableFeedVersionsTable
  timetable_routes: TimetableRoutesTable
  timetable_stops: TimetableStopsTable
  timetable_pattern_stops: TimetablePatternStopsTable
  timetable_trips: TimetableTripsTable
  timetable_services: TimetableServicesTable
  timetable_service_dates: TimetableServiceDatesTable
  timetable_stop_links: TimetableStopLinksTable
}

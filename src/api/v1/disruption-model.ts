// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from '@hono/zod-openapi'
import type { Kysely } from 'kysely'

import type {
  DisruptionListItem,
  ImpactDto,
} from '../../modules/disruptions/disruptions-read-repository.js'
import { categoryTitleEn } from '../../modules/disruptions/domain/category-title-en.js'
import { classifyElevatorNotice } from '../../modules/disruptions/domain/elevator-notice.js'
import { EVENT_CAUSES } from '../../modules/disruptions/domain/event-cause.js'
import { classifyLocationScope } from '../../modules/disruptions/domain/location-scope.js'
import type { LocationScopeResult } from '../../modules/disruptions/domain/location-scope.js'
import type {
  CurrentTranslationState,
  HistoryTranslationDto,
  TranslationProvenanceDto,
} from '../../modules/disruptions/translation/translations-read.js'
import { UNTRANSLATED_PROVIDERS } from '../../modules/disruptions/translation/translate-disruptions.js'
import { findMonitorStationsByRbls } from '../../modules/monitor/monitor-repository.js'
import type { DB } from '../../platform/database/types.js'
import { toPlainText } from '../../platform/security/html-sanitizer.js'
import { paginationSchema } from './dto.js'

/**
 * Öffentliches Störungsmodell von /v1 (Schemas und Mapper), getrennt von den
 * Routen in disruptions.route.ts (ADR-0054, S3). Andere Routen (Haltestelle,
 * Startseite, Feeds) nutzen dieselben Bausteine.
 */

const operatorRefSchema = z.object({ id: z.number().int(), slug: z.string(), name: z.string() })
const categoryRefSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  title_en: z.string().nullable().openapi({
    description:
      'Curated English display title (ADR-0039), not machine-translated. null when none is maintained; show `title` then.',
  }),
  short_name: z.string().nullable(),
})
const impactSchema = z.object({
  line: z.string().nullable(),
  precision: z.enum(['stop', 'line', 'coordinates', 'area', 'unknown']),
})

const kindMetaSchema = z
  .object({
    reason: z.string().nullable(),
    location: z.string().nullable(),
    station: z.string().nullable(),
    status: z.string().nullable(),
    towards: z.string().nullable(),
  })
  .nullable()

// Machine translation (ADR-0034) — additive, the German fields above stay
// the canonical content. Provenance is explicit so no consumer has to guess
// that a text is machine-translated.
const translationProvenanceSchema = z
  .object({
    method: z.enum(['machine_translation']),
    provider: z.enum(['azure-ai-translator']).openapi({
      description: 'The translation service that produced the machine translation.',
    }),
    source_language: z.enum(['de']),
    review_status: z.enum(['machine', 'human_reviewed', 'human_edited']).openapi({
      description:
        '"machine": not reviewed by a person. "human_reviewed": checked by a person, text unchanged. "human_edited": corrected by a person. A successful machine translation is always "machine".',
    }),
    quality_status: z.enum(['active', 'flagged']).openapi({
      description:
        '"flagged": reported as possibly wrong and under review, still shown. Withdrawn translations are never served at all (see `translation_availability`).',
    }),
    generated_at: z.string().openapi({
      description: 'When the machine translation was generated (ISO 8601).',
    }),
  })
  .openapi('TranslationProvenance')

export const disruptionTranslationSchema = z
  .object({
    title: z.string(),
    description: z.string().openapi({
      description:
        'Plain text derived from `description_html`, including the same read-time station suffix as the German `description` (station names are never translated).',
    }),
    description_html: z
      .string()
      .openapi({ description: 'Sanitized HTML, same allowlist as the German field.' }),
    provenance: translationProvenanceSchema,
  })
  .openapi('DisruptionTranslation')

const updateTranslationSchema = z
  .object({ description: z.string(), provenance: translationProvenanceSchema })
  .openapi('DisruptionUpdateTranslation')

const relatedDisruptionSchema = z
  .object({
    id: z.string().openapi({ example: '18-veranstaltung-2026-09-27' }),
    title: z.string(),
    kind: z.enum(['disruption', 'construction', 'elevator']),
    is_news: z.boolean().openapi({
      description: 'A pre-announcement of the same event is related as well — this tells it apart.',
    }),
    status: z.enum(['active', 'deleted']),
    start_time: z.string().nullable(),
    effective_end_time: z.string().nullable(),
    shared_lines: z.array(z.string()).openapi({ description: 'Lines both disruptions affect.' }),
    shared_causes: z.array(z.enum(EVENT_CAUSES)).openapi({
      description:
        'Fine-grained causes both disruptions name (derived from the German text, e.g. `event` for "Veranstaltung").',
    }),
    relation: z.enum(['shared_cause', 'incident_phase']).openapi({
      description:
        'How the link was made: `shared_cause` (shared recognised cause, overlapping time) or `incident_phase` (same start to the minute, same title, same lines).',
    }),
    is_stop_notice: z.boolean().openapi({
      description:
        'A stop-display text (see `stop_notice`, ADR-0044) — lets clients group stop notices apart from line-wide messages.',
    }),
    repeat_count: z.number().int().min(1).openapi({
      description:
        'How many word-identical related disruptions (same title, description and lines) this entry stands for; 1 when unique. The entry shown is the most relevant of them (active first, then newest start).',
      example: 1,
    }),
  })
  .openapi('RelatedDisruption')

// Exported for reuse by GET /v1/monitor/stations/{id}/disruptions
// (api/v1/monitor.route.ts) — same public Disruption shape, filtered
// differently, not a separate schema (ADR-0005: one canonical shape
// across providers/entry points).
const incidentMemberSchema = z
  .object({
    id: z.string().openapi({ description: 'Id of the disruption (its slug).' }),
    title: z.string(),
    description: z.string().openapi({ description: 'Current German text of this message.' }),
    status: z.enum(['active', 'deleted']),
    lines: z.array(z.string()).openapi({ description: 'Lines of this message, sorted.' }),
    start_time: z.string().nullable(),
    first_seen_at: z.string(),
    deleted_at: z.string().nullable(),
    effective_end_time: z.string().nullable().openapi({
      description: 'Same meaning as `effective_end_time` of a disruption (ADR-0035).',
    }),
  })
  .openapi('IncidentMember')

export const incidentSchema = z
  .object({
    id: z.string().openapi({
      example: '25-26-polizeieinsatz-2026-11-20',
      description:
        "Slug of the incident: the id of its message seen first. Every member's own id stays valid; a client showing the incident page can link all of them there.",
    }),
    title: z.string().openapi({
      example: 'Polizeieinsatz',
      description:
        'Title without line prefix, shared by every member. Show it together with `lines`.',
    }),
    full_title: z.string().openapi({
      example: '25, 26: Polizeieinsatz',
      description:
        'The Wiener Linien title format built from `lines` and `title`, e.g. for a page title.',
    }),
    lines: z.array(z.string()).openapi({ description: 'All lines of all members, sorted.' }),
    status: z
      .enum(['active', 'deleted'])
      .openapi({ description: '`active` while any member is active.' }),
    start_time: z.string(),
    end_time: z.string().nullable().openapi({
      description: 'When the last member ended; `null` while one is active.',
    }),
    disruptions: z.array(incidentMemberSchema).openapi({
      description: 'All members including this one, in the order they were first seen.',
    }),
  })
  .openapi('Incident')

export const disruptionSchema = z
  .object({
    id: z.string().openapi({ example: 'u1-gleisarbeiten-2026-08' }),
    provider: z.string().openapi({ example: 'wiener-linien' }),
    operator: operatorRefSchema,
    source_url: z.string().nullable().openapi({
      example: 'https://www.unsereoebb.at/verkehrsmeldungen/baustelle_a1',
      description:
        'Link to the original message at the provider (currently ÖBB/unsereoebb.at only, ADR-0042); always an https URL. `null` when the provider has no per-message page (Wiener Linien). Clients showing provider text should show a source notice with this link.',
    }),
    kind: z.enum(['disruption', 'construction', 'elevator']),
    is_news: z.boolean(),
    is_stop_change: z.boolean(),
    is_campaign: z.boolean().openapi({
      description:
        'ADR-0050: the text is an operator campaign (e.g. „Kein Platz für Gewalt“), marked by hand, not a disruption. Show it once and apart from disruptions, not per stop.',
    }),
    category_id: z.number().int(),
    category: categoryRefSchema,
    title: z.string(),
    description: z.string(),
    description_html: z.string(),
    status: z.enum(['active', 'deleted']),
    start_time: z.string().nullable(),
    end_time: z.string().nullable().openapi({
      description:
        'End of the message as the provider sends it; `null` when unknown or when it lies before `start_time` (the feed contradicts itself, ADR-0035).',
    }),
    resume_time: z.string().nullable(),
    first_seen_at: z.string(),
    last_changed_at: z.string().openapi({
      description:
        'Last change of the stored content/data (text, category, status, times). Not a freshness signal: an unchanged disruption the feed keeps reporting keeps an old value — see `last_seen_at`.',
    }),
    last_seen_at: z.string().nullable().openapi({
      description:
        'When the provider feed last positively reported this disruption (latest sighting of any of its source entries). Moves on every import tick that still reports it, even when nothing changed. `null`: no source sighting recorded.',
    }),
    effective_end_time: z.string().nullable().openapi({
      description:
        'Lifecycle-safe expected end (ADR-0035): for every current source entry of a grouped disruption its `resume_time`, or `end_time` when it has no `resume_time`; the latest of these. `null` when any current entry has no such time, and always for `kind: "elevator"` (whose times are a repair-slot window). Unlike `end_time`/`resume_time` (aggregated display values, unchanged), this may be used to tell whether the disruption has ended: ended once it lies in the past and `last_seen_at` is not later.',
    }),
    description_changed_at: z.string().nullable().openapi({
      description:
        'When the message text (`description`) last actually changed. Unlike `last_changed_at`, it does not move on a pure end/resume-time refresh. `null`: the text is unchanged since `first_seen_at` — there is no "update" to show.',
    }),
    impacts: z.array(impactSchema),
    confirmation_count: z.number().int().openapi({
      description:
        'Display-only "N people confirmed this" counter (ADR-0012) — never affects status/kind/visibility.',
      example: 0,
    }),
    kind_meta: kindMetaSchema.openapi({
      description:
        'Elevator-specific detail, non-null only for kind:"elevator". Note that `start_time`/`end_time` above are Wiener Linien\'s next scheduled repair-slot window, not the outage\'s actual start — `reason`/`status` here are the only place the real outage information (e.g. "bis 2030 außer Betrieb") is available.',
    }),
    elevator_notice: z.enum(['maintenance', 'outage']).nullable().openapi({
      description:
        'Only for `kind: "elevator"` (ADR-0046): `maintenance` is a planned elevator service slot (Wiener Linien newsList "Aufzugsservice"), `outage` an elevator outage (Wiener Linien real-time feed "Aufzugsstörungen"). Derived from the source category, not from the text. `null` for every other kind and for an elevator from a category not known to be either.',
    }),
    location_scope: z.enum(['line', 'stations', 'unresolved']).openapi({
      description:
        '"line": no specific stop named (line-wide). "stations": one or more affected_stations resolved. "unresolved": the source named specific stops, but the current static mapping could not resolve any of them — never treat this the same as "line" for display purposes without saying so, but never guess a location for it either (ADR-0027).',
    }),
    affected_stations: z
      .array(
        z.object({
          station_id: z.number().int().openapi({
            description:
              "oeffi-api monitor_stations.id (Wiener Linien's own HALTESTELLEN_ID) — not yet a provider-neutral stop id; see ADR-0027.",
          }),
          name: z.string(),
          directions: z.array(z.string()).openapi({
            description:
              'Direction codes actually confirmed affected (e.g. only ["H"]) — never both directions merely because the station serves both.',
          }),
        }),
      )
      .openapi({
        description:
          'Always empty for location_scope "line"/"unresolved" — never a guessed station.',
      }),
    translations: z.object({ en: disruptionTranslationSchema.optional() }).openapi({
      description:
        'Machine translations of exactly the German `title`/`description`/`description_html` above. Always present; `en` is present only when a complete, current, non-withdrawn translation of the current German text exists — never a partial or outdated one. The German fields remain the original. For `kind: "elevator"` the title is as a rule just the station name and is never sent to the translator: `en.title` is the German `title` verbatim, only the body is translated.',
    }),
    related: z.array(relatedDisruptionSchema).openapi({
      description:
        'Directly related disruptions (ADR-0040) — a derived display link, never a merge: each keeps its own id, text and history. Related means all of: same `kind`, at least one shared line, a shared recognised cause from the title (fall back: description), and overlapping time. Also related, without a recognised cause: phases of one incident — same `kind`, same `start_time` to the minute, same title and the same lines; `shared_causes` is then empty. Not transitive (only direct neighbours, no cluster id). Word-identical entries are collapsed into one with `repeat_count`; at most 10 entries, active before concluded, then newest `start_time` first. The related entry may lie outside the current page or filter. Members of the same `incident` (ADR-0047) are not repeated here. Always present; empty when there is none.',
    }),
    stop_notice: z
      .object({
        group: z.string().openapi({
          example: '25-gleisbauarbeiten-2026-11',
          description:
            "Id of the disruption (acute or construction work) the notice belongs to: of its `related` entries that are not stop notices, the one whose start lies closest to the notice's own. Equal for all stop notices of that disruption. Without such a disruption: the earliest related, still active stop notice (shared line and recognised cause) that started at most 10 minutes earlier and has no such disruption either — an incident reported only on the displays. Otherwise the notice names itself. Never derived from proximity or similar text.",
        }),
        mentioned_lines: z.array(z.string()).openapi({
          description:
            'Lines the notice text names after "Linie(n)" or "Ersatzbus", restricted to known lines, in order of mention. Not a statement about cause: a text can name a line as a mere location. Often the affected line, where `impacts` only has the line of the platform.',
        }),
      })
      .nullable()
      .openapi({
        description:
          'Set for an active stop notice (ADR-0044): Wiener Linien\'s "Störung Kurz", the text of the display at individual stops. One incident arrives as one notice per platform, and the line in `impacts` is the line of that platform. Notices are linked into one event when their text is the same, or when they are in force at the same time at stops close to each other — a derived display link, never a merge. `null` for everything else, including ended notices.',
      }),
    incident: incidentSchema.nullable().openapi({
      description:
        'The incident this message belongs to (ADR-0047): several Wiener Linien messages describing one event — phases of an incident, or a message for several lines and its follow-ups per line. Each message stays a disruption of its own; the incident groups them. `null` for a message that shares its incident with no other one.',
    }),
    translation_availability: z
      .object({ en: z.enum(['available', 'unavailable', 'withdrawn']) })
      .openapi({
        description:
          '"available": `translations.en` is present. "unavailable": no translation of the current text (not yet translated, predates the feature, or failed). "withdrawn": a translation exists but was withdrawn after review and is deliberately not served.',
      }),
  })
  .openapi('Disruption')

const disruptionDetailSchema = disruptionSchema
  .extend({
    updates: z.array(
      z.object({
        timestamp: z.string(),
        description: z.string(),
        translations: z.object({ en: updateTranslationSchema.optional() }).openapi({
          description:
            'Machine translation of exactly this history entry, if it was translated. Always present; older entries stay German only.',
        }),
      }),
    ),
  })
  .openapi('DisruptionDetail')

export const listResponseSchema = z.object({
  data: z.array(disruptionSchema),
  meta: z.object({ pagination: paginationSchema }),
})

export const detailResponseSchema = z.object({ data: disruptionDetailSchema })

function toPublicImpact(impact: ImpactDto) {
  return { line: impact.line, precision: impact.precision }
}

const DEFAULT_LOCATION_SCOPE: LocationScopeResult = { locationScope: 'line', affectedStations: [] }

/**
 * ADR-0031: some Wiener Linien "Störung Kurz" (category 3) feed entries
 * carry no elaboration beyond a short title, duplicated verbatim into
 * description (live example: "Züge halten" / "Gegenüber", with `impacts:
 * []` since the feed provides no `relatedLines` for this entry class
 * either) — the raw feed itself has nothing more descriptive to offer, but
 * a resolved affected station (ADR-0027) is often the missing context.
 * Detected narrowly, only when description is byte-identical to title, so
 * the overwhelming majority of disruptions (whose description genuinely
 * differs from the title) are never touched. Read-time only — the stored
 * row is never rewritten, since `affected_stations` is itself a read-time
 * RBL correlation (resolveLocationScopes), not persisted on the row.
 */
/**
 * Station names come from the periodically imported `monitor_stations` CSV
 * (Wiener Linien's own static directory), not from sanitize()'d feed HTML —
 * `descriptionHtml` is documented and served as safe-to-render markup, so a
 * station name containing HTML-special characters must not be spliced into
 * it unescaped.
 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * The station suffix for a terse message, or `null` when none applies.
 * Decided on the German original only, and appended verbatim to the
 * English translation as well (ADR-0034) — station names are proper names
 * and never go through the translator.
 */
function terseStationSuffix(
  title: string,
  description: string,
  affectedStations: LocationScopeResult['affectedStations'],
): string | null {
  if (description !== title || affectedStations.length === 0) {
    return null
  }
  return affectedStations.map((s) => s.name).join(', ')
}

function withStationSuffix(
  description: string,
  descriptionHtml: string,
  stationNames: string | null,
): { description: string; descriptionHtml: string } {
  if (stationNames === null) {
    return { description, descriptionHtml }
  }
  return {
    description: `${description} (${stationNames})`,
    descriptionHtml: `${descriptionHtml} (${escapeHtml(stationNames)})`,
  }
}

function toPublicProvenance(provenance: TranslationProvenanceDto) {
  return {
    method: 'machine_translation' as const,
    // The only translation provider so far; the enum grows additively.
    provider: provenance.provider as 'azure-ai-translator',
    source_language: 'de' as const,
    review_status: provenance.reviewStatus,
    quality_status: provenance.qualityStatus,
    generated_at: provenance.generatedAt,
  }
}

function toPublicTranslations(
  state: CurrentTranslationState | undefined,
  stationNames: string | null,
) {
  const en = state?.availability === 'available' ? state.en : undefined
  if (!en) {
    return {
      translations: {},
      translation_availability: {
        en: state?.availability === 'withdrawn' ? ('withdrawn' as const) : ('unavailable' as const),
      },
    }
  }
  const { description, descriptionHtml } = withStationSuffix(
    toPlainText(en.descriptionHtml),
    en.descriptionHtml,
    stationNames,
  )
  return {
    translations: {
      en: {
        title: en.title,
        description,
        description_html: descriptionHtml,
        provenance: toPublicProvenance(en.provenance),
      },
    },
    translation_availability: { en: 'available' as const },
  }
}

/** GET /v1/disruptions/{id}'s `updates[]` — exported for tests. */
export function toPublicUpdates(
  updates: Array<{
    timestamp: string
    description: string
    translations?: { en?: HistoryTranslationDto }
  }>,
  /** `false` für Provider ohne Übersetzung (ADR-0042, isTranslatable). */
  translatable = true,
) {
  return updates.map((update) => {
    const en = translatable ? update.translations?.en : undefined
    return {
      timestamp: update.timestamp,
      description: update.description,
      translations: en
        ? { en: { description: en.description, provenance: toPublicProvenance(en.provenance) } }
        : {},
    }
  })
}

/**
 * Exported for reuse by api/v1/monitor.route.ts — see disruptionSchema
 * above. `location` defaults to "line"/[] only for a caller that has none
 * to pass in; every route that reuses the shared `disruptionSchema` shape
 * must resolve and pass its own (see `resolveLocationScopes`, also
 * exported below) — a caller relying on the default here would otherwise
 * assert a genuinely line-wide message even for an alert that DID resolve
 * to a specific stop (as happened in api/v1/monitor.route.ts's station-scoped disruptions endpoint, which
 * had been skipping this resolution entirely).
 */
/** Nur https-URLs gehen als `source_url` hinaus (ADR-0042); alles andere wird `null`. */
export function publicSourceUrl(raw: string | null | undefined): string | null {
  if (!raw) return null
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' ? url.href : null
  } catch {
    return null
  }
}

export function toPublicDisruption(
  item: DisruptionListItem,
  location: LocationScopeResult = DEFAULT_LOCATION_SCOPE,
) {
  const stationNames = terseStationSuffix(item.title, item.description, location.affectedStations)
  const { description, descriptionHtml } = withStationSuffix(
    item.description,
    item.descriptionHtml,
    stationNames,
  )
  return {
    id: item.id,
    provider: item.provider,
    operator: item.operator,
    source_url: publicSourceUrl(item.sourceUrl),
    kind: item.kind,
    is_news: item.isNews,
    is_stop_change: item.isStopChange,
    is_campaign: item.isCampaign,
    category_id: item.category.id,
    category: {
      id: item.category.id,
      title: item.category.title,
      title_en: categoryTitleEn(item.category.id, item.category.title),
      short_name: item.category.shortName,
    },
    title: item.title,
    description,
    description_html: descriptionHtml,
    status: item.status,
    start_time: item.startTime,
    // End before start: the feed contradicts itself, the end is unknown
    // (plausibleEndTime, Nachtrag 2026-12-04 zu ADR-0035).
    end_time:
      item.endTime && item.startTime && Date.parse(item.endTime) < Date.parse(item.startTime)
        ? null
        : item.endTime,
    resume_time: item.resumeTime,
    first_seen_at: item.firstSeenAt,
    last_changed_at: item.lastChangedAt,
    last_seen_at: item.lastSeenAt ?? null,
    effective_end_time: item.effectiveEndTime ?? null,
    description_changed_at: item.descriptionChangedAt,
    impacts: item.impacts.map(toPublicImpact),
    confirmation_count: item.confirmationCount,
    kind_meta: item.kindMeta,
    elevator_notice: classifyElevatorNotice(item.kind, item.category.id),
    location_scope: location.locationScope,
    affected_stations: location.affectedStations.map((s) => ({
      station_id: s.stationId,
      name: s.name,
      directions: s.directions,
    })),
    related: (item.related ?? []).map((related) => ({
      id: related.id,
      title: related.title,
      kind: related.kind,
      is_news: related.isNews,
      status: related.status,
      start_time: related.startTime,
      effective_end_time: related.effectiveEndTime,
      shared_lines: related.sharedLines,
      shared_causes: related.sharedCauses,
      relation: related.relation,
      is_stop_notice: related.isStopNotice,
      repeat_count: related.repeatCount,
    })),
    stop_notice: item.stopNotice
      ? { group: item.stopNotice.group, mentioned_lines: item.stopNotice.mentionedLines }
      : null,
    incident: item.incident
      ? {
          id: item.incident.id,
          title: item.incident.title,
          full_title: item.incident.fullTitle,
          lines: item.incident.lines,
          status: item.incident.status,
          start_time: item.incident.startTime,
          end_time: item.incident.endTime,
          disruptions: item.incident.disruptions.map((m) => ({
            id: m.id,
            title: m.title,
            description: m.description,
            status: m.status,
            lines: m.lines,
            start_time: m.startTime,
            first_seen_at: m.firstSeenAt,
            deleted_at: m.deletedAt,
            effective_end_time: m.effectiveEndTime,
          })),
        }
      : null,
    // ÖBB-Texte werden nie übersetzt ausgeliefert (ADR-0042) — auch nicht,
    // falls aus der Zeit vor ADR-0026 noch eine passende Übersetzung liegt.
    ...toPublicTranslations(
      isTranslatable(item.provider) ? item.translations : undefined,
      stationNames,
    ),
  }
}

/** Provider, deren Texte übersetzt ausgeliefert werden dürfen (nicht UNTRANSLATED_PROVIDERS). */
export function isTranslatable(provider: string): boolean {
  return !UNTRANSLATED_PROVIDERS.includes(provider)
}

/**
 * Resolves `location_scope`/`affected_stations` for a batch of disruptions
 * in one round trip: collects every item's own `relatedStopRbls`, resolves
 * the combined, deduplicated RBL set against `monitor_platforms`/
 * `monitor_stations` exactly once (`findMonitorStationsByRbls`), then
 * classifies each disruption from its own slice of that result — never a
 * per-disruption query (ADR-0027).
 */
export async function resolveLocationScopes(
  db: Kysely<DB>,
  items: DisruptionListItem[],
): Promise<Map<string, LocationScopeResult>> {
  // classifyLocationScope's `relatedStopRbls.length === 0` branch means
  // "genuinely line-wide" only for a provider that actually has the RBL
  // concept (Wiener Linien). A provider without one (e.g. ÖBB — mapOebbFeed
  // stores geographic `states`, never provider_meta.relatedStops) would
  // otherwise ALSO always present an empty relatedStopRbls array, and get
  // mislabeled "line" even though nothing about it is actually line-wide —
  // it's simply a provider this scope concept doesn't apply to at all.
  // `unresolved` is the honest answer: no location was resolved, without
  // asserting the WL-specific "no stop named" meaning of `line`.
  const wienerLinienItems = items.filter((item) => item.provider === 'wiener-linien')
  const allRbls = [...new Set(wienerLinienItems.flatMap((item) => item.relatedStopRbls))]
  const resolvedRows = await findMonitorStationsByRbls(db, allRbls)
  const byRbl = new Map(resolvedRows.map((r) => [r.rbl, r]))

  const result = new Map<string, LocationScopeResult>()
  for (const item of items) {
    if (item.provider !== 'wiener-linien') {
      result.set(item.id, { locationScope: 'unresolved', affectedStations: [] })
      continue
    }
    const resolved = item.relatedStopRbls
      .map((rbl) => byRbl.get(rbl))
      .filter((r): r is NonNullable<typeof r> => r !== undefined)
      .map((r) => ({ stationId: r.stationId, name: r.name, direction: r.direction }))
    result.set(item.id, classifyLocationScope(item.relatedStopRbls, resolved))
  }
  return result
}

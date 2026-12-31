// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { RawDisruptionFeedEntry, RawFeedBatch } from '../../modules/disruptions/provider.js'

/**
 * Maps a validated, already-parsed ÖBB RSS/XML feed (parseOebbFeedXml
 * output, passed through modules/disruptions/domain/feed-validator.ts's
 * validateOebbFeed) into the canonical RawFeedBatch/RawDisruptionFeedEntry
 * shape (modules/disruptions/provider.ts). Port of the legacy system's
 * scripts/import_oebb.php process_oebb_item() — see docs/adr/0009-oebb-category-and-
 * state-mapping.md for the category-id/provider_meta decisions this
 * mapping encodes.
 *
 * Verified against a real, live fetch of the feed during this task —
 * this surfaced two corrections versus the initial legacy-code-derived
 * port (see the ADR's "Nachtrag" for the full account):
 *
 *  - `<guid isPermaLink="true">...` carries an attribute, so fast-xml-parser
 *    produces `{'#text': ..., '@_isPermaLink': ...}` for it, not a bare
 *    string — the same "string or attributed object" shape `<category>`
 *    already had, now handled generically for every such field via
 *    `fieldText()`/`fieldDomain()` below (previously guid-specific code
 *    assumed a bare string and threw on `.trim()`).
 *  - `<category domain="type">` values are the German display labels
 *    "Baustelle"/"Störfall", not the feed URL's own query-parameter keys
 *    ("baustelle"/"streckeninfo") — legacy's `OEBB_CATEGORY_MAP` (and this
 *    module's own first version) only recognized the latter, silently
 *    dropping every "Störfall" item (arguably the more important
 *    category — a real incident, not planned construction). "streckeninfo"
 *    is kept as a defensive alias in case it appears under different
 *    circumstances.
 *
 * Unlike Wiener Linien, ÖBB has no dynamic per-feed category list (see
 * the migration seeding categories.id -2/-3) and never carries related
 * line names or elevator attributes — those canonical fields are always
 * empty/null here. Individual malformed items (no usable guid slug, no
 * recognized category) are skipped, not fatal — mirrors legacy's
 * per-item `write_log(...); return null;`, matching the split already
 * documented on validateOebbFeed (channel-level structure only, no
 * per-item spot check).
 */

/** Fixed mapping — see the migration that seeds these two rows. */
const OEBB_CATEGORY_IDS: Record<string, number> = {
  baustelle: -2,
  störfall: -3,
  streckeninfo: -3,
}

/** `<category domain="...">text</category>` and `<guid isPermaLink="...">text</guid>` share this shape — a bare string when the element has no attributes, an object when it does. */
interface OebbAttributedFieldRaw {
  '@_domain'?: string
  '#text'?: string
}
type OebbFieldRaw = string | OebbAttributedFieldRaw

interface OebbItemRaw {
  title?: string
  description?: string
  link?: OebbFieldRaw
  guid?: OebbFieldRaw
  pubDate?: string
  category?: OebbFieldRaw[]
}

interface OebbFeedRaw {
  rss: { channel: { item?: OebbItemRaw[] } }
}

function fieldDomain(entry: OebbFieldRaw): string | null {
  return typeof entry === 'string' ? null : (entry['@_domain'] ?? null)
}

function fieldText(entry: OebbFieldRaw | undefined): string | undefined {
  if (entry === undefined) {
    return undefined
  }
  return typeof entry === 'string' ? entry : entry['#text']
}

/** Slug from GUID URL: "...~baustelle_wienfloridsdorf-flughafenwien~" -> the middle segment. */
const GUID_SLUG_PATTERN = /~([^~/]+)~\s*$/

function extractExternalId(guid: OebbFieldRaw | undefined): string | null {
  const text = fieldText(guid)
  if (!text) {
    return null
  }
  const match = GUID_SLUG_PATTERN.exec(text.trim())
  return match ? (match[1] ?? null) : null
}

/** Strips empty `<p>&nbsp;</p>`-style paragraphs the feed sometimes wraps descriptions in. */
const EMPTY_PARAGRAPH_PATTERN = /<p>\s*(&nbsp;|\s)*<\/p>/gi

function cleanDescriptionHtml(description: string | undefined): string {
  return (description ?? '').replace(EMPTY_PARAGRAPH_PATTERN, '').trim()
}

const TITLE_DATE_RANGE_PATTERN = /\((\d{2})\.(\d{2})\.(\d{4})\s*-\s*(\d{2})\.(\d{2})\.(\d{4})\)/

/**
 * The feed has no dedicated start/end field — the window lives embedded
 * in the title, e.g. "A1 Westbahn (13.04.2026 - 27.05.2026)". Treated as
 * UTC wall-clock start-of-day/end-of-day, the same documented
 * simplification providers/wiener-linien/mapping.ts's
 * parseGermanDateTimeSeconds already uses for its own title-adjacent
 * timestamp parsing (not verified against a live feed sample in this
 * phase; low-stakes for construction-window display data).
 */
function parseTitleDateRange(title: string): {
  startTimeSeconds: number | null
  endTimeSeconds: number | null
} {
  const match = TITLE_DATE_RANGE_PATTERN.exec(title)
  if (!match) {
    return { startTimeSeconds: null, endTimeSeconds: null }
  }
  const [, startDay, startMonth, startYear, endDay, endMonth, endYear] = match
  const startMs = Date.UTC(Number(startYear), Number(startMonth) - 1, Number(startDay), 0, 0, 0)
  const endMs = Date.UTC(Number(endYear), Number(endMonth) - 1, Number(endDay), 23, 59, 59)
  return {
    startTimeSeconds: Number.isNaN(startMs) ? null : Math.floor(startMs / 1000),
    endTimeSeconds: Number.isNaN(endMs) ? null : Math.floor(endMs / 1000),
  }
}

function parsePubDateIso(pubDate: string | undefined): string | null {
  if (!pubDate) {
    return null
  }
  const ms = Date.parse(pubDate)
  return Number.isNaN(ms) ? null : new Date(ms).toISOString()
}

/** Maps the ÖBB verkehrsmeldungen feed (OEBB_FEED_URL / source "oebb"). */
export function mapOebbFeed(raw: unknown): RawFeedBatch {
  const data = raw as OebbFeedRaw
  const items = data.rss.channel.item ?? []

  const entries: RawDisruptionFeedEntry[] = []
  for (const item of items) {
    const externalId = extractExternalId(item.guid)
    if (externalId === null) {
      continue
    }

    let categoryId: number | null = null
    const states: string[] = []
    for (const cat of item.category ?? []) {
      const domain = fieldDomain(cat)
      const text = (fieldText(cat) ?? '').trim()
      if (domain === 'type') {
        categoryId = OEBB_CATEGORY_IDS[text.toLowerCase()] ?? null
      } else if (domain === 'state' && text.length > 0) {
        states.push(text)
      }
    }
    if (categoryId === null) {
      continue
    }

    const title = (item.title ?? '').trim()
    const { startTimeSeconds, endTimeSeconds } = parseTitleDateRange(title)

    entries.push({
      source: item,
      externalId,
      title,
      descriptionHtml: cleanDescriptionHtml(item.description),
      categoryId,
      startTimeSeconds,
      endTimeSeconds,
      // The feed has no resumption-time concept at all (unlike WL's
      // aufzugsservice window).
      resumeTimeSeconds: null,
      relatedLineNames: [],
      elevatorAttributes: null,
      // Bundesland tags have no canonical-model column (ADR-0005/ADR-0009)
      // — carried verbatim, never required for core functionality.
      providerMeta: {
        states,
        url: fieldText(item.link) ?? null,
        pubDate: parsePubDateIso(item.pubDate),
      },
    })
  }

  // No legacy equivalent of Wiener Linien's traffic_info_group merge
  // algorithm exists for ÖBB (oebb_disruption has no group column at
  // all) — every item is always its
  // own atomic Disruption.
  return { categoryGroups: [], categories: [], entries, applyGrouping: false }
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { toPublicDisruption } from './disruption-model.js'

/**
 * Pure RSS 2.0 / Atom 1.0 serialization for the disruption feeds
 * (api/v1/feeds.route.ts, ADR-0036). No I/O, no clock: everything a feed
 * shows — including its channel-level timestamp — is derived from the
 * entries passed in, so the same data always yields the same bytes (and
 * therefore the same ETag).
 *
 * HTML content is emitted entity-escaped (RSS `<description>`, Atom
 * `type="html"`) rather than as CDATA: escaping has no `]]>` edge case and
 * every feed reader decodes it the same way.
 */

export type PublicDisruption = ReturnType<typeof toPublicDisruption>

export interface FeedEntry {
  id: string
  title: string
  link: string
  contentHtml: string
  published: Date
  updated: Date
  categories: string[]
}

export interface FeedMeta {
  title: string
  description: string
  /** Human-facing site the feed belongs to (channel `<link>`). */
  siteUrl: string
  /** Absolute URL of this very feed document (`rel="self"`). */
  selfUrl: string
  language: string
}

// Characters XML 1.0 forbids outright — even escaped. A single one from an
// upstream text would otherwise make the whole document unparseable.
// eslint-disable-next-line no-control-regex
const INVALID_XML_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g

export function escapeXml(value: string): string {
  return value
    .replace(INVALID_XML_CHARS, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * Stored descriptions reference mirrored images API-relatively
 * (`/v1/media/...`, MEDIA_URL_PREFIX). A feed reader resolves relative URLs
 * against the feed's own location at best, so they are made absolute here.
 * Protocol-relative (`//host`) and absolute URLs are left untouched.
 */
export function absolutizeUrls(html: string, origin: string): string {
  return html.replace(/(\s(?:src|href)=")\/(?!\/)/g, `$1${origin}/`)
}

function uniqueLines(disruption: PublicDisruption): string[] {
  const lines = disruption.impacts
    .map((impact) => impact.line)
    .filter((line): line is string => line !== null)
  return [...new Set(lines)]
}

/** Legacy-compatible item title: `"{lines}: [{category}] {title}"`. */
export function feedEntryTitle(disruption: PublicDisruption): string {
  const lines = uniqueLines(disruption)
  const prefix = lines.length > 0 ? `${lines.join('/')}: ` : ''
  return `${prefix}[${disruption.category.title}] ${disruption.title}`
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function toFeedEntry(
  disruption: PublicDisruption,
  urls: { siteUrl: string; apiOrigin: string },
): FeedEntry {
  const lines = uniqueLines(disruption)
  const stations = [...new Set(disruption.affected_stations.map((s) => s.name))]

  let contentHtml = absolutizeUrls(disruption.description_html, urls.apiOrigin)
  if (lines.length > 0) {
    contentHtml += `<p><b>Betroffene Linien:</b> ${lines.map(escapeHtml).join(', ')}</p>`
  }
  if (stations.length > 0) {
    contentHtml += `<p><b>Betroffene Stationen:</b> ${stations.map(escapeHtml).join(', ')}</p>`
  }
  // Quellenvermerk mit Link zur Originalmeldung, wo der Anbieter eine hat
  // (ÖBB, ADR-0042) — der Feed gibt den fremden Text sonst ohne Herkunft weiter.
  if (disruption.source_url) {
    contentHtml += `<p><b>Quelle:</b> ${escapeHtml(disruption.operator.name)} – <a href="${escapeHtml(disruption.source_url)}">Originalmeldung</a></p>`
  }

  const published = new Date(disruption.start_time ?? disruption.first_seen_at)
  // Deliberately not last_changed_at: it also moves on the ~5-minute
  // end/resume-time refresh without the text changing, which would mark
  // every entry unread over and over in a feed reader.
  const updated = new Date(disruption.description_changed_at ?? disruption.first_seen_at)

  return {
    id: disruption.id,
    title: feedEntryTitle(disruption),
    link: `${urls.siteUrl.replace(/\/+$/, '')}/stoerung/${encodeURIComponent(disruption.id)}/`,
    contentHtml,
    published,
    updated: updated > published ? updated : published,
    categories: [disruption.category.title, disruption.operator.name],
  }
}

/** Latest entry timestamp, or `null` for an empty feed. */
function lastUpdated(entries: FeedEntry[]): Date | null {
  let latest: Date | null = null
  for (const entry of entries) {
    if (latest === null || entry.updated > latest) {
      latest = entry.updated
    }
  }
  return latest
}

export function buildRssFeed(entries: FeedEntry[], meta: FeedMeta): string {
  const latest = lastUpdated(entries)
  const items = entries.map((entry) =>
    [
      '    <item>',
      `      <title>${escapeXml(entry.title)}</title>`,
      `      <link>${escapeXml(entry.link)}</link>`,
      `      <guid isPermaLink="true">${escapeXml(entry.link)}</guid>`,
      `      <pubDate>${entry.published.toUTCString()}</pubDate>`,
      ...entry.categories.map((category) => `      <category>${escapeXml(category)}</category>`),
      `      <description>${escapeXml(entry.contentHtml)}</description>`,
      '    </item>',
    ].join('\n'),
  )

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
    '  <channel>',
    `    <title>${escapeXml(meta.title)}</title>`,
    `    <link>${escapeXml(meta.siteUrl)}</link>`,
    `    <description>${escapeXml(meta.description)}</description>`,
    `    <language>${escapeXml(meta.language)}</language>`,
    `    <atom:link href="${escapeXml(meta.selfUrl)}" rel="self" type="application/rss+xml"/>`,
    ...(latest ? [`    <lastBuildDate>${latest.toUTCString()}</lastBuildDate>`] : []),
    ...items,
    '  </channel>',
    '</rss>',
    '',
  ].join('\n')
}

export function buildAtomFeed(entries: FeedEntry[], meta: FeedMeta): string {
  // Atom requires a feed-level <updated>. For an empty feed there is no
  // entry to take it from; the Unix epoch keeps the output deterministic
  // (and is what "nothing has ever changed here" honestly means).
  const latest = lastUpdated(entries) ?? new Date(0)
  const items = entries.map((entry) =>
    [
      '  <entry>',
      `    <id>${escapeXml(entry.link)}</id>`,
      `    <title>${escapeXml(entry.title)}</title>`,
      `    <link rel="alternate" type="text/html" href="${escapeXml(entry.link)}"/>`,
      `    <published>${entry.published.toISOString()}</published>`,
      `    <updated>${entry.updated.toISOString()}</updated>`,
      ...entry.categories.map((category) => `    <category term="${escapeXml(category)}"/>`),
      `    <content type="html">${escapeXml(entry.contentHtml)}</content>`,
      '  </entry>',
    ].join('\n'),
  )

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="${escapeXml(meta.language)}">`,
    `  <id>${escapeXml(meta.selfUrl)}</id>`,
    `  <title>${escapeXml(meta.title)}</title>`,
    `  <subtitle>${escapeXml(meta.description)}</subtitle>`,
    `  <link rel="self" type="application/atom+xml" href="${escapeXml(meta.selfUrl)}"/>`,
    `  <link rel="alternate" type="text/html" href="${escapeXml(meta.siteUrl)}"/>`,
    `  <updated>${latest.toISOString()}</updated>`,
    '  <author><name>öffi.at</name></author>',
    ...items,
    '</feed>',
    '',
  ].join('\n')
}

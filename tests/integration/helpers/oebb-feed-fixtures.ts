// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

export interface OebbEntrySpec {
  guidSlug: string
  title: string
  description?: string
  categoryType?: 'baustelle' | 'streckeninfo'
  states?: string[]
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Builds a verkehrsmeldungen RSS/XML feed body with N `<item>` entries. */
export function buildOebbFeed(entries: OebbEntrySpec[]): string {
  const items = entries
    .map((entry) => {
      const states = entry.states ?? ['Wien']
      const categoryType = entry.categoryType ?? 'baustelle'
      return `
    <item>
      <title>${escapeXml(entry.title)}</title>
      <description>${escapeXml(entry.description ?? 'Beschreibung')}</description>
      <link>https://www.unsereoebb.at/verkehrsmeldungen/${escapeXml(entry.guidSlug)}</link>
      <guid>https://www.unsereoebb.at/verkehrsmeldungen~${escapeXml(entry.guidSlug)}~</guid>
      <pubDate>Mon, 01 Jan 2026 08:00:00 +0100</pubDate>
      <category domain="type">${categoryType}</category>
      ${states.map((state) => `<category domain="state">${escapeXml(state)}</category>`).join('\n      ')}
    </item>`
    })
    .join('')

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>ÖBB Verkehrsmeldungen</title>${items}
  </channel>
</rss>`
}

export function buildEmptyOebbFeed(): string {
  return buildOebbFeed([])
}

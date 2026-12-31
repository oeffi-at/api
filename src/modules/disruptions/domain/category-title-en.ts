// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Curated English display titles for disruption categories (ADR-0039).
 *
 * Category titles come from the source feeds and are German only
 * (`upsertCategories()` for Wiener Linien, fixed seeds for -1/-2/-3). The
 * set is small and changes rarely, so English titles are maintained here by
 * hand instead of being machine-translated: no translator call, no AI
 * provenance, reviewed through the normal PR process.
 *
 * Each entry is pinned to the German title it was written for. If a feed
 * reuses an id for a different category (or renames it), the English title
 * is withheld (`null`) instead of labelling the new category wrongly — the
 * frontend then shows the German original.
 *
 * Covers the categories currently delivered by the feeds (1, 2, 3, 13296,
 * -1, -2, -3) and the historical Wiener Linien categories still referenced
 * by migrated legacy disruptions.
 */

interface CuratedCategoryTitle {
  de: string
  en: string
}

const CATEGORY_TITLES_EN: ReadonlyMap<number, CuratedCategoryTitle> = new Map([
  // Wiener Linien, current trafficInfoList / newsList
  [1, { de: 'Aufzugsstörungen', en: 'Elevator outages' }],
  [2, { de: 'Störung Lang', en: 'Long disruption' }],
  [3, { de: 'Störung Kurz', en: 'Short disruption' }],
  [13296, { de: 'Aktuelles', en: 'News' }],
  [-1, { de: 'Aufzugsservice', en: 'Elevator service' }],
  // ÖBB (ADR-0009)
  [-2, { de: 'Baustelle', en: 'Construction site' }],
  [-3, { de: 'Streckeninfo', en: 'Route information' }],
  // Historical Wiener Linien categories (legacy data)
  [-99, { de: 'Sondernachricht', en: 'Special notice' }],
  [9, { de: 'Rettungseinsatz', en: 'Ambulance operation' }],
  [11, { de: 'Feuerwehreinsatz', en: 'Fire brigade operation' }],
  [12, { de: 'Verkehrsunfall', en: 'Traffic accident' }],
  [13, { de: 'Fremder Verkehrsunfall', en: 'Third-party traffic accident' }],
  [14, { de: 'Betriebsstörung', en: 'Operational disruption' }],
  [20, { de: 'Schadhaftes Fahrzeug', en: 'Defective vehicle' }],
  [21, { de: 'Bauarbeiten', en: 'Construction work' }],
  [22, { de: 'Demonstration', en: 'Demonstration' }],
  [25, { de: 'Falschparker', en: 'Illegally parked vehicle' }],
  [28, { de: 'Gleisschaden', en: 'Track damage' }],
  [33, { de: 'Stromstörung', en: 'Power failure' }],
  [36, { de: 'Verunreinigung', en: 'Contamination' }],
  [37, { de: 'Wasserrohrgebrechen', en: 'Burst water main' }],
  [45, { de: 'Fahrzeug im Gleis', en: 'Vehicle on the tracks' }],
  [46, { de: 'Verkehrsüberlastung', en: 'Traffic congestion' }],
  [47, { de: 'Polizeieinsatz', en: 'Police operation' }],
  [223, { de: 'Haltestellenverlegung', en: 'Stop relocation' }],
  [9001, { de: 'Störung lang', en: 'Long disruption' }],
  [9101, { de: 'Stoerung Kurz', en: 'Short disruption' }],
  [9701, { de: 'Aufzugsstörungen', en: 'Elevator outages' }],
])

function normalizeTitle(title: string): string {
  return title.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase()
}

/** Curated English title, or `null` when none is maintained for this exact id + German title. */
export function categoryTitleEn(categoryId: number, germanTitle: string): string | null {
  const curated = CATEGORY_TITLES_EN.get(categoryId)
  if (!curated || normalizeTitle(curated.de) !== normalizeTitle(germanTitle)) {
    return null
  }
  return curated.en
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql, type Expression, type RawBuilder } from 'kysely'

/**
 * Tolerant matching for the Abfahrtsmonitor station search
 * (GET /v1/monitor/stations).
 *
 * Both the query and the stored names go through the same normalization, so
 * the user may type with or without umlauts, in any case and with or without
 * punctuation: "Schönbrunn", "schoenbrunn" and "schonbrunn" all become
 * "schonbrunn"; "Aßmayergasse" and "assmayergasse" both "assmayergasse".
 *
 * Steps (identical in {@link normalizeStationSearchText} and
 * {@link normalizedSqlText}):
 *  1. lower case
 *  2. ä→a, ö→o, ü→u, é/è→e, ß→ss
 *  3. ae→a, oe→o, ue→u (spelled-out umlauts)
 *  4. everything except a–z/0–9 becomes a single space, trimmed
 *
 * Step 3 also shortens a few ordinary spellings ("Neue" → "neu") — harmless,
 * because both sides are shortened the same way.
 */
export function normalizeStationSearchText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[äÄ]/g, 'a')
    .replace(/[öÖ]/g, 'o')
    .replace(/[üÜ]/g, 'u')
    .replace(/[éèÉÈ]/g, 'e')
    .replace(/ß/g, 'ss')
    .replace(/ae/g, 'a')
    .replace(/oe/g, 'o')
    .replace(/ue/g, 'u')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/** The query split into normalized words; empty when nothing searchable is left. */
export function stationSearchWords(query: string): string[] {
  const normalized = normalizeStationSearchText(query)
  return normalized === '' ? [] : normalized.split(' ')
}

/**
 * SQL counterpart of {@link normalizeStationSearchText}. Upper-case umlauts are
 * mapped explicitly instead of relying on `lower()`, whose handling of
 * non-ASCII letters depends on the database locale.
 */
export function normalizedSqlText(column: Expression<string>): RawBuilder<string> {
  return sql<string>`btrim(regexp_replace(replace(replace(replace(replace(lower(translate(${column}, 'ÄÖÜäöüÉÈéè', 'aouaoueeee')), 'ß', 'ss'), 'ae', 'a'), 'oe', 'o'), 'ue', 'u'), '[^a-z0-9]+', ' ', 'g'))`
}

/**
 * Municipality whose name alone is no useful hit: nearly every station lies
 * in Vienna, so "wien" would otherwise list arbitrary stations. A Vienna
 * station is still found through its own name, and "wien karlsplatz" works
 * because "karlsplatz" matches the name.
 */
export const STATION_SEARCH_GENERIC_MUNICIPALITY = 'Wien'

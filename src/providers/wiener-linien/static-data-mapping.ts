// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type {
  RawLineGeometryEntry,
  RawStopEntry,
} from '../../modules/shared/static-transit-data-provider.js'

/**
 * Maps Vienna's public Open Data WFS GeoJSON feeds (already
 * `JSON.parse`d by static-data-client.ts) into the canonical
 * StaticTransitDataBatch shape (modules/shared/static-transit-data-provider.ts).
 *
 * Verified against a real, live fetch of both feeds during this task —
 * not solely inferred from the legacy system's scripts/import_static_data.php,
 * which turned out to have drifted from the
 * feeds' current actual shape in one material way: `LBEZEICHNUNG` (line
 * names) uses ", " (comma+space) as its separator, but `HLINIEN` (a
 * station's serving lines) uses a bare "," with no space — legacy's
 * single `explode(', ', ...)` call on both would silently mis-split
 * HLINIEN today. Both are handled correctly below via a trim-after-split.
 *
 * Deliberately does NOT use `LTYP` (line type code) — the live feed
 * returns values (9–13) outside legacy's own 8-row `line_type` id range,
 * a second, independent case of drift. Mode classification instead
 * reuses the existing name-pattern-based modules/lines/mode-classifier.ts
 * (already fixture-tested against real Wiener Linien line names) — see
 * docs/adr/0011-static-data-scope-and-map-endpoint.md.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFeatureCollection(value: unknown): value is { features: unknown[] } {
  return isRecord(value) && value.type === 'FeatureCollection' && Array.isArray(value.features)
}

export interface WfsCompleteness {
  complete: boolean
  reason?: string
}

/**
 * Whether a WFS `FeatureCollection` is the complete result set rather than
 * one page of it. Both feeds are used as full snapshots — a truncated
 * stations response would read as thousands of retired stops — so a
 * detectably partial response is rejected before it reaches stop
 * reconciliation or the deletion guard.
 *
 * GeoServer's GeoJSON output carries `numberMatched`/`numberReturned`
 * (WFS 2.0 semantics; live `OEFFHALTESTOGD` fetch 2026-09-06:
 * `numberMatched === numberReturned === 10407`) and, depending on version,
 * `totalFeatures` (may be the string "unknown"). None of them is
 * guaranteed, so a missing or non-numeric field is simply not checked —
 * only a contradiction that is actually present counts as incomplete.
 */
export function checkWfsCompleteness(raw: unknown): WfsCompleteness {
  if (!isFeatureCollection(raw)) {
    // Structural rejection is mapLinesWfs/mapStationsWfs's job.
    return { complete: true }
  }
  const featureCount = raw.features.length
  const meta = raw as Record<string, unknown>
  const numberReturned = typeof meta.numberReturned === 'number' ? meta.numberReturned : null
  const numberMatched = typeof meta.numberMatched === 'number' ? meta.numberMatched : null
  const totalFeatures = typeof meta.totalFeatures === 'number' ? meta.totalFeatures : null

  if (numberReturned !== null && numberReturned !== featureCount) {
    return {
      complete: false,
      reason: `numberReturned=${numberReturned}, aber ${featureCount} Features geliefert`,
    }
  }
  if (numberMatched !== null && numberReturned !== null && numberReturned < numberMatched) {
    return {
      complete: false,
      reason: `numberReturned=${numberReturned} < numberMatched=${numberMatched}`,
    }
  }
  if (numberMatched !== null && numberReturned === null && featureCount < numberMatched) {
    return {
      complete: false,
      reason: `${featureCount} Features geliefert < numberMatched=${numberMatched}`,
    }
  }
  if (totalFeatures !== null && featureCount < totalFeatures) {
    return {
      complete: false,
      reason: `${featureCount} Features geliefert < totalFeatures=${totalFeatures}`,
    }
  }
  return { complete: true }
}

/** Splits a comma-separated line-name list, tolerating both ", " (LBEZEICHNUNG) and "," (HLINIEN) — see module doc above. */
function splitLineNames(raw: string): string[] {
  return raw
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0)
}

function isLonLatPair(value: unknown): value is [number, number] {
  return (
    Array.isArray(value) &&
    value.length >= 2 &&
    typeof value[0] === 'number' &&
    typeof value[1] === 'number'
  )
}

/**
 * Maps the OEFFLINIENOGD line-geometry feed.
 *
 * @returns entries (one per line name × geometry feature — a feature
 *          naming several co-routed lines produces one entry per line,
 *          sharing that feature's path), or `null` if the feed's root
 *          shape is structurally invalid. Individual malformed features
 *          are skipped, not fatal (mirrors the disruptions module's
 *          validator/mapper split — see feed-validator.ts's module doc).
 */
export function mapLinesWfs(raw: unknown): RawLineGeometryEntry[] | null {
  if (!isFeatureCollection(raw)) {
    return null
  }

  const entries: RawLineGeometryEntry[] = []
  for (const feature of raw.features) {
    if (!isRecord(feature) || !isRecord(feature.geometry) || !isRecord(feature.properties)) {
      continue
    }
    if (feature.geometry.type !== 'LineString' || !Array.isArray(feature.geometry.coordinates)) {
      continue
    }
    const path = feature.geometry.coordinates.filter(isLonLatPair)
    if (path.length < 2) {
      continue
    }

    const rawNames = feature.properties.LBEZEICHNUNG
    if (typeof rawNames !== 'string') {
      continue
    }
    for (const lineName of splitLineNames(rawNames)) {
      entries.push({ lineName, path })
    }
  }

  return entries
}

/**
 * Maps the OEFFHALTESTOGD stops feed.
 *
 * @returns stops, or `null` if the feed's root shape is structurally
 *          invalid. Individual malformed features are skipped.
 */
export function mapStationsWfs(raw: unknown): RawStopEntry[] | null {
  if (!isFeatureCollection(raw)) {
    return null
  }

  const stops: RawStopEntry[] = []
  for (const feature of raw.features) {
    if (!isRecord(feature) || !isRecord(feature.geometry) || !isRecord(feature.properties)) {
      continue
    }
    if (feature.geometry.type !== 'Point' || !isLonLatPair(feature.geometry.coordinates)) {
      continue
    }
    const { OBJECTID, HTXT, HTXTK, HLINIEN } = feature.properties
    if (typeof OBJECTID !== 'number' && typeof OBJECTID !== 'string') {
      continue
    }
    if (typeof HTXT !== 'string' || HTXT.trim() === '') {
      continue
    }

    const [lon, lat] = feature.geometry.coordinates
    stops.push({
      externalId: String(OBJECTID),
      name: HTXT.trim(),
      shortName: typeof HTXTK === 'string' && HTXTK.trim() !== '' ? HTXTK.trim() : null,
      lat,
      lon,
      lineNames: typeof HLINIEN === 'string' ? splitLineNames(HLINIEN) : [],
    })
  }

  return stops
}

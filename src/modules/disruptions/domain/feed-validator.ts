// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Structural validation for external feeds before they are processed. Port
 * of libs/Import/FeedValidator.php. A
 * feed that fails this check is never processed — existing data stays
 * untouched and the source is marked stale/degraded by the calling job.
 *
 * Pure functions, no HTTP/DB access, so they stay fixture-testable — see
 * feed-validator.test.ts, ported from the legacy FeedValidatorTest.php
 * cases (same fixture files, mirrored under
 * src/providers/wiener-linien/fixtures/).
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Mirrors PHP's isset(): present in the object AND not null/undefined. */
function hasValue(record: Record<string, unknown>, key: string): boolean {
  return key in record && record[key] !== null && record[key] !== undefined
}

/**
 * Validates the Wiener Linien trafficInfoList (disruptions) feed shape.
 *
 * @returns list of errors; empty means valid
 */
export function validateDisruptionsFeed(data: unknown): string[] {
  const errors: string[] = []

  if (!isRecord(data) || !isRecord(data.data)) {
    errors.push('Feed hat keine data-Wurzel oder ist kein Objekt')
    return errors
  }

  const root = data.data
  for (const key of ['trafficInfoCategoryGroups', 'trafficInfoCategories', 'trafficInfos']) {
    if (!(key in root)) {
      errors.push(`Feld data.${key} fehlt`)
      continue
    }
    if (!Array.isArray(root[key])) {
      errors.push(`Feld data.${key} ist kein Array`)
    }
  }

  if (errors.length > 0) {
    return errors
  }

  // Spot-check: every trafficInfos entry needs at least a unique name and a
  // title (mirrors legacy's break-on-first-error behavior).
  const trafficInfos = root.trafficInfos as unknown[]
  for (let index = 0; index < trafficInfos.length; index++) {
    const info = trafficInfos[index]
    if (!isRecord(info) || !hasValue(info, 'name') || !hasValue(info, 'title')) {
      errors.push(`trafficInfos[${index}] hat kein name/title-Feld`)
      break
    }
  }

  return errors
}

/**
 * Validates the Wiener Linien newsList (news/elevators) feed shape.
 *
 * @returns list of errors; empty means valid
 */
export function validateNewsFeed(data: unknown): string[] {
  const errors: string[] = []

  if (!isRecord(data) || !isRecord(data.data)) {
    errors.push('Feed hat keine data-Wurzel oder ist kein Objekt')
    return errors
  }

  const root = data.data
  if (!hasValue(root, 'pois')) {
    errors.push('Feld data.pois fehlt')
    return errors
  }
  if (!Array.isArray(root.pois)) {
    errors.push('Feld data.pois ist kein Array')
    return errors
  }

  const pois = root.pois
  for (let index = 0; index < pois.length; index++) {
    const poi = pois[index] as unknown
    if (!isRecord(poi) || !hasValue(poi, 'name') || !hasValue(poi, 'title')) {
      errors.push(`pois[${index}] hat kein name/title-Feld`)
      break
    }
  }

  return errors
}

/**
 * Validates the ÖBB verkehrsmeldungen RSS/XML feed shape, already parsed
 * into a plain object by providers/oebb/oebb-client.ts's
 * `parseOebbFeedXml`. Port of `FeedValidator::validateOebbFeed` (see the legacy system's libs/Import/
 * FeedValidator.php).
 *
 * Unlike the WL validators above, there is no per-item spot check here —
 * legacy's ÖBB validator only ever checked the channel itself; malformed
 * individual `<item>`s are skipped defensively in mapping.ts's
 * mapOebbFeed, mirroring process_oebb_item()'s own per-field `continue`
 * behavior instead of failing the whole feed.
 *
 * A channel with zero children at all (`<channel></channel>`, or no
 * `<channel>` element whatsoever) is rejected as broken. A channel with
 * ordinary RSS metadata (title/link/description) but zero `<item>`s is
 * NOT an error — "no current baustellen/streckeninfos" is a legitimate,
 * common feed state.
 *
 * @returns list of errors; empty means valid
 */
export function validateOebbFeed(data: unknown): string[] {
  const errors: string[] = []

  if (!isRecord(data) || !isRecord(data.rss) || !isRecord(data.rss.channel)) {
    errors.push('Feed hat kein <channel>-Element oder Channel ist leer/kaputt')
  }

  return errors
}

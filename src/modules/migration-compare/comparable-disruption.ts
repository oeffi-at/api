// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Comparison of legacy and v1; see README.md for how this module is used.
 *
 * The shared shape both `normalize-legacy.ts` and `normalize-v1.ts` map
 * into. Deliberately only the fields present, and meaningfully comparable,
 * on **both** sides. Legacy exposes several fields v1 deliberately does
 * not (ADR-0005/0009) — these are
 * never part of this shape, so they can never show up as a false-positive
 * diff:
 *
 *  - `stations`/`locations` (station names, lat/lon) — v1's `impacts` only
 *    carries `{line, precision}`, no station identity or coordinates.
 *  - `ids` (merged `traffic_info_group` member ids) — no v1 concept of
 *    exposing raw group membership publicly.
 *  - `timestamp_deleted` — v1 has no dedicated deletion timestamp field
 *    (see oeffi's DisruptionBody.svelte using `last_changed_at` as a
 *    substitute display value, not a guaranteed-equal field).
 *
 * `category_id` is likewise excluded — legacy's raw DB integer has no
 * guaranteed correlation to v1's independently-upserted category id
 * (Phase 2 upserts categories fresh from the live WL feed). Categories are
 * compared by `categoryTitle` instead.
 */
export interface ComparableDisruption {
  title: string
  startTimeEpoch: number | null
  endTimeEpoch: number | null
  kind: string
  categoryTitle: string
  deleted: boolean
  /** Sorted, deduped. */
  lineNames: string[]
}

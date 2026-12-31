// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The documented data incident of June 2024: for exactly one week (and about
 * half an hour) the legacy record contains ~210k very short-lived notices
 * from thousands of `wl_id`s that otherwise do not occur (~70 % of them were
 * deleted within 15 minutes; 5 000 distinct wl_ids per day instead of ~50).
 * The boundaries are taken from the legacy `timestamp_created` at minute
 * resolution (Vienna time): the first mass run is 2024-06-18 16:40, the last
 * row 2024-06-25 17:11.
 *
 * Compared against our `disruptions.first_seen_at`, which the legacy history
 * migration filled from the legacy creation time. The purge tool only works
 * inside this window.
 */
export const INCIDENT_PROVIDER_ID = 'wiener-linien'

/** `[from, to)` — 2024-06-18 16:40 to 2024-06-25 17:12, Europe/Vienna (CEST). */
export const INCIDENT_WINDOW = {
  from: new Date('2024-06-18T14:40:00Z'),
  to: new Date('2024-06-25T15:12:00Z'),
} as const

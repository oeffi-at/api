// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Stable, distinct advisory-lock keys (see platform/database/advisory-lock.ts)
 * for each Wiener Linien import job — arbitrary but fixed, so a lock taken
 * by one process is recognized by the next cron tick's process too.
 */
export const WL_TRAFFIC_LOCK_KEY = 727_001
export const WL_NEWS_LOCK_KEY = 727_002
export const WL_STATIC_DATA_LOCK_KEY = 727_004
// 727_003 is OEBB_LOCK_KEY (jobs/oebb-lock-keys.ts) — not a gap.
export const WL_MONITOR_STATIC_LOCK_KEY = 727_005

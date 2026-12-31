// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Stable, distinct advisory-lock key (see platform/database/advisory-lock.ts)
 * for the ÖBB import job — arbitrary but fixed, so a lock taken by one
 * process is recognized by the next cron tick's process too. Kept in its
 * own file (not appended to wiener-linien-lock-keys.ts) since it isn't a
 * Wiener Linien concern; the numeric value continues that file's 727_00x
 * range purely so the two files are easy to eyeball together, not because
 * they're otherwise related.
 */
export const OEBB_LOCK_KEY = 727_003

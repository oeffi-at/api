// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Advisory-lock key (see platform/database/advisory-lock.ts) for the
 * one-time legacy history migration job — kept separate from
 * wiener-linien-lock-keys.ts since this is not a Wiener Linien feed lock.
 */
export const LEGACY_MIGRATION_LOCK_KEY = 727_003

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Stable advisory-lock key (see platform/database/advisory-lock.ts) for the
 * machine-translation job — continues the 727_00x range of
 * wiener-linien-lock-keys.ts/oebb-lock-keys.ts so all job keys are easy to
 * eyeball together.
 */
export const TRANSLATION_LOCK_KEY = 727_006

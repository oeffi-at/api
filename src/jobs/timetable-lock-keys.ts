// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Advisory-lock key of the timetable import (ADR-0055) — continues the
 * 727_00x range (727_006 is TRANSLATION_LOCK_KEY). One lock for all feeds:
 * they run one after another in the same process.
 */
export const TIMETABLE_LOCK_KEY = 727_007

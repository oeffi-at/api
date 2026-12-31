// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { SourceStatusView } from '../../source-health/source-status.js'

export const MONITOR_REALTIME_SOURCE = 'monitor_realtime'
const MAX_AGE_MS = 2 * 60_000

/** Availability is an observation from a real upstream request, not an import status. */
export function monitorRealtimeStatus(found?: SourceStatusView, now = Date.now()) {
  const fresh = found?.lastAttemptAt != null && now - found.lastAttemptAt.getTime() <= MAX_AGE_MS
  return {
    source: MONITOR_REALTIME_SOURCE,
    status: fresh ? found.status : ('stale' as const),
    last_success_at: found?.lastSuccessAt?.toISOString() ?? null,
    last_attempt_at: found?.lastAttemptAt?.toISOString() ?? null,
    message: fresh
      ? found.message
      : 'Kein aktueller Live-Abruf erfasst. Die Erreichbarkeit der Live-Abfahrtszeiten ist unbekannt.',
  }
}

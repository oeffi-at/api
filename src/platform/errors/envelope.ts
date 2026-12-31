// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Uniform error response shape for the /v1 API, per ADR-0006: { error: { code, message, details? } }.
 *
 * Note: the health endpoint (src/api/v1/health.route.ts) does NOT use this
 * envelope — its {status,time,version} shape was already fixed in Phase 0 and "down" is a valid health-check outcome,
 * not an application error. This envelope is for genuine errors on real
 * domain endpoints (from Phase 2 onward) and is exercised in Phase 1 only
 * via a dedicated test route (see src/app/error-handler.test.ts).
 */
export interface ErrorEnvelope {
  error: {
    code: string
    message: string
    details?: unknown
  }
}

export function buildErrorEnvelope(
  code: string,
  message: string,
  details?: unknown,
): ErrorEnvelope {
  return details === undefined
    ? { error: { code, message } }
    : { error: { code, message, details } }
}

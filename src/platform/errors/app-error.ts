// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Thrown by route handlers for expected, application-level failures.
 * Caught by src/app/error-handler.ts and mapped to the uniform error
 * envelope (see envelope.ts / ADR-0006). Anything that escapes as a plain
 * Error is treated as unexpected and never has its message leaked to the
 * client — see error-handler.ts.
 */
export class AppError extends Error {
  readonly code: string
  readonly httpStatus: number
  readonly details?: unknown
  /** Zusätzliche Antwort-Header (z. B. `Retry-After` beim 429); der Error-Handler setzt sie. */
  readonly headers?: Record<string, string>

  constructor(
    code: string,
    httpStatus: number,
    message: string,
    details?: unknown,
    headers?: Record<string, string>,
  ) {
    super(message)
    this.name = 'AppError'
    this.code = code
    this.httpStatus = httpStatus
    this.details = details
    this.headers = headers
  }
}

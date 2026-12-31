// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * TranslationProvider capability (ADR-0034) — defined here, in the
 * consuming module, not under providers/* (same dependency inversion as
 * DisruptionProvider/WeatherProvider, ADR-0002 point 2). Deliberately
 * translation-only and batch-shaped: no generic "AI" abstraction.
 */

export type TranslationFormat = 'text' | 'html'

export interface TranslationRequest {
  sourceLanguage: string
  targetLanguage: string
  format: TranslationFormat
  inputs: string[]
}

/**
 * Failure classes the translation job acts on differently:
 *  - `bad_request`: this request's inputs were rejected (isolate them);
 *  - everything else: the provider/configuration is unhealthy right now
 *    (stop the run, retry in a later one). This includes
 *    `invalid_response` — the provider answered, but not in the expected
 *    shape (too large, unparseable, wrong count or target language). It is
 *    never trusted and nothing is stored; it says nothing about the
 *    individual inputs, so none of them is recorded as failed.
 */
export type TranslationFailure =
  | 'timeout'
  | 'network'
  | 'rate_limited'
  | 'server_error'
  | 'bad_request'
  | 'auth'
  | 'invalid_response'
  | 'blocked'

export type TranslationResult =
  { ok: true; outputs: string[] } | { ok: false; failure: TranslationFailure; status?: number }

export interface TranslationProvider {
  /** Stored as `translation_cache.translation_provider` and exposed as provenance, e.g. 'azure-ai-translator'. */
  readonly providerId: string
  readonly limits: {
    maxInputsPerRequest: number
    maxCharsPerRequest: number
  }
  /**
   * On success, `outputs` has exactly one entry per input, in input order.
   * Never throws.
   */
  translate(request: TranslationRequest): Promise<TranslationResult>
}

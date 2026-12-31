// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from 'zod'

import type {
  TranslationProvider,
  TranslationRequest,
  TranslationResult,
} from '../../modules/translations/provider.js'
import { safeFetchWithOutcome } from '../../platform/http/safe-http-client.js'
import type { SafeFetchFailure } from '../../platform/http/safe-http-client.js'

/**
 * Azure AI Translator (Text Translation REST API v3.0) behind the
 * TranslationProvider port (ADR-0034). Only ever called from the
 * translation job — never from a request path.
 *
 * `maxRetries: 0`: translation is non-critical, and a timed-out request
 * may already have been processed and billed. A failed batch simply stays
 * a cache miss for a later run.
 */

export const AZURE_TRANSLATOR_PROVIDER_ID = 'azure-ai-translator'

/** Azure v3 documents 1000 array elements and 50,000 characters per request; both stay far below. */
const AZURE_MAX_INPUTS_PER_REQUEST = 1000
const MAX_CHARS_PER_REQUEST = 10_000

export interface AzureTranslatorConfig {
  endpoint: string
  /** Secret — kept private to this instance, never logged or returned. */
  subscriptionKey: string
  region: string | null
  timeoutMs: number
  maxBytes: number
  batchSize: number
}

const responseSchema = z.array(
  z.object({
    translations: z.array(z.object({ text: z.string(), to: z.string() })).min(1),
  }),
)

function classify(failure: SafeFetchFailure): TranslationResult {
  switch (failure.reason) {
    case 'timeout':
      return { ok: false, failure: 'timeout' }
    case 'network':
      return { ok: false, failure: 'network' }
    case 'http_status': {
      const status = failure.status ?? 0
      if (status === 429) return { ok: false, failure: 'rate_limited', status }
      if (status === 401 || status === 403) return { ok: false, failure: 'auth', status }
      if (status >= 500) return { ok: false, failure: 'server_error', status }
      if (status === 400 || status === 413) return { ok: false, failure: 'bad_request', status }
      return { ok: false, failure: 'invalid_response', status }
    }
    case 'too_large':
      return { ok: false, failure: 'invalid_response' }
    case 'invalid_url':
    case 'blocked':
    case 'redirect':
      return { ok: false, failure: 'blocked' }
  }
}

export class AzureTranslatorClient implements TranslationProvider {
  readonly providerId = AZURE_TRANSLATOR_PROVIDER_ID
  readonly limits: TranslationProvider['limits']
  readonly #config: AzureTranslatorConfig
  readonly #fetchImpl: typeof fetch

  constructor(config: AzureTranslatorConfig, fetchImpl: typeof fetch = fetch) {
    this.#config = config
    this.#fetchImpl = fetchImpl
    this.limits = {
      maxInputsPerRequest: Math.max(1, Math.min(config.batchSize, AZURE_MAX_INPUTS_PER_REQUEST)),
      maxCharsPerRequest: MAX_CHARS_PER_REQUEST,
    }
  }

  async translate(request: TranslationRequest): Promise<TranslationResult> {
    if (request.inputs.length === 0) {
      return { ok: true, outputs: [] }
    }
    if (request.inputs.length > this.limits.maxInputsPerRequest) {
      return { ok: false, failure: 'bad_request' }
    }

    let url: URL
    try {
      // Appended, not resolved: a custom-domain endpoint carries its own
      // path prefix (…/translator/text/v3.0), which must be kept.
      url = new URL(`${this.#config.endpoint.replace(/\/+$/, '')}/translate`)
    } catch {
      return { ok: false, failure: 'blocked' }
    }
    url.searchParams.set('api-version', '3.0')
    url.searchParams.set('from', request.sourceLanguage)
    url.searchParams.set('to', request.targetLanguage)
    url.searchParams.set('textType', request.format === 'html' ? 'html' : 'plain')

    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=UTF-8',
      'Ocp-Apim-Subscription-Key': this.#config.subscriptionKey,
    }
    if (this.#config.region) {
      headers['Ocp-Apim-Subscription-Region'] = this.#config.region
    }

    const outcome = await safeFetchWithOutcome(
      url.toString(),
      {
        allowedHosts: [url.hostname],
        connectTimeoutMs: this.#config.timeoutMs,
        totalTimeoutMs: this.#config.timeoutMs,
        maxBytes: this.#config.maxBytes,
        maxRedirects: 0,
        maxRetries: 0,
        method: 'POST',
        headers,
        body: JSON.stringify(request.inputs.map((text) => ({ Text: text }))),
      },
      this.#fetchImpl,
    )
    if (!outcome.ok) {
      return classify(outcome)
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(outcome.result.body.toString('utf-8'))
    } catch {
      return { ok: false, failure: 'invalid_response' }
    }
    const validated = responseSchema.safeParse(parsed)
    if (!validated.success || validated.data.length !== request.inputs.length) {
      return { ok: false, failure: 'invalid_response' }
    }
    const outputs: string[] = []
    for (const entry of validated.data) {
      const translation = entry.translations[0]
      if (!translation || translation.to.toLowerCase() !== request.targetLanguage.toLowerCase()) {
        return { ok: false, failure: 'invalid_response' }
      }
      outputs.push(translation.text)
    }
    return { ok: true, outputs }
  }

  /** Never reveal the key through accidental serialization. */
  toJSON(): Record<string, unknown> {
    return { providerId: this.providerId, endpoint: this.#config.endpoint }
  }
}

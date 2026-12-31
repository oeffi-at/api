// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vitest'

import { AzureTranslatorClient } from './azure-translator-client.js'
import type { AzureTranslatorConfig } from './azure-translator-client.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const fixture = (name: string) => readFileSync(path.join(__dirname, 'fixtures', name), 'utf-8')

const KEY = 'azure-secret-key-do-not-log'
const CONFIG: AzureTranslatorConfig = {
  endpoint: 'https://beispiel.cognitiveservices.azure.com/translator/text/v3.0',
  subscriptionKey: KEY,
  region: 'westeurope',
  timeoutMs: 50,
  maxBytes: 1024 * 1024,
  batchSize: 25,
}

const REQUEST = {
  sourceLanguage: 'de',
  targetLanguage: 'en',
  format: 'text' as const,
  inputs: ['U1: Verspätungen', 'Züge halten'],
}

function respond(body: string, status = 200) {
  return vi
    .fn()
    .mockResolvedValue(
      new Response(body, { status, headers: { 'content-type': 'application/json' } }),
    )
}

describe('AzureTranslatorClient', () => {
  it('translates a batch and sends the documented v3 request', async () => {
    const fetchImpl = respond(fixture('azure_translate_success.json'))
    const client = new AzureTranslatorClient(CONFIG, fetchImpl)

    const result = await client.translate(REQUEST)

    expect(result).toEqual({ ok: true, outputs: ['U1: Delays', 'Trains are stopping'] })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0] as [URL, RequestInit]
    expect(url.toString()).toBe(
      'https://beispiel.cognitiveservices.azure.com/translator/text/v3.0/translate?api-version=3.0&from=de&to=en&textType=plain',
    )
    expect(init.method).toBe('POST')
    expect(init.headers).toMatchObject({
      'Ocp-Apim-Subscription-Key': KEY,
      'Ocp-Apim-Subscription-Region': 'westeurope',
    })
    expect(JSON.parse(String(init.body))).toEqual([
      { Text: 'U1: Verspätungen' },
      { Text: 'Züge halten' },
    ])
  })

  it('uses textType=html for html inputs', async () => {
    const fetchImpl = respond('[{"translations":[{"text":"<p>x</p>","to":"en"}]}]')
    const client = new AzureTranslatorClient(CONFIG, fetchImpl)
    await client.translate({ ...REQUEST, format: 'html', inputs: ['<p>x</p>'] })
    expect(String(fetchImpl.mock.calls[0]![0])).toBe(
      'https://beispiel.cognitiveservices.azure.com/translator/text/v3.0/translate?api-version=3.0&from=de&to=en&textType=html',
    )
  })

  it.each([
    'https://beispiel.cognitiveservices.azure.com/translator/text/v3.0',
    'https://beispiel.cognitiveservices.azure.com/translator/text/v3.0/',
    'https://beispiel.cognitiveservices.azure.com/translator/text/v3.0//',
  ])('appends /translate to the configured base path %s exactly once', async (endpoint) => {
    const fetchImpl = respond(fixture('azure_translate_success.json'))
    await new AzureTranslatorClient({ ...CONFIG, endpoint }, fetchImpl).translate(REQUEST)
    const url = String(fetchImpl.mock.calls[0]![0])
    expect(url).toBe(
      'https://beispiel.cognitiveservices.azure.com/translator/text/v3.0/translate?api-version=3.0&from=de&to=en&textType=plain',
    )
    expect(url).not.toContain('//translate')
    expect(url.split('/translator/text/v3.0').length).toBe(2)
  })

  it.each([
    [400, 'bad_request'],
    [401, 'auth'],
    [403, 'auth'],
    [429, 'rate_limited'],
    [500, 'server_error'],
    [503, 'server_error'],
  ])('maps HTTP %i to %s, without any retry', async (status, failure) => {
    const fetchImpl = respond(fixture('azure_translate_error_400.json'), status)
    const result = await new AzureTranslatorClient(CONFIG, fetchImpl).translate(REQUEST)
    expect(result).toEqual({ ok: false, failure, status })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('reports a timeout without retrying (a timed-out request may already be billed)', async () => {
    const fetchImpl = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    )
    const result = await new AzureTranslatorClient(
      CONFIG,
      fetchImpl as unknown as typeof fetch,
    ).translate(REQUEST)
    expect(result).toEqual({ ok: false, failure: 'timeout' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('rejects a malformed response', async () => {
    const result = await new AzureTranslatorClient(
      CONFIG,
      respond(fixture('azure_translate_malformed.json')),
    ).translate({ ...REQUEST, inputs: ['U1: Verspätungen'] })
    expect(result).toEqual({ ok: false, failure: 'invalid_response' })
  })

  it('rejects non-JSON and a wrong number of results', async () => {
    const client = (body: string) => new AzureTranslatorClient(CONFIG, respond(body))
    expect(await client('<html>oops</html>').translate(REQUEST)).toEqual({
      ok: false,
      failure: 'invalid_response',
    })
    expect(
      await client('[{"translations":[{"text":"U1: Delays","to":"en"}]}]').translate(REQUEST),
    ).toEqual({ ok: false, failure: 'invalid_response' })
  })

  it('rejects a result in the wrong target language', async () => {
    const result = await new AzureTranslatorClient(
      CONFIG,
      respond('[{"translations":[{"text":"x","to":"fr"}]}]'),
    ).translate({ ...REQUEST, inputs: ['x'] })
    expect(result).toEqual({ ok: false, failure: 'invalid_response' })
  })

  it('refuses a batch above its own input limit without a request', async () => {
    const fetchImpl = vi.fn()
    const client = new AzureTranslatorClient({ ...CONFIG, batchSize: 1 }, fetchImpl)
    expect(await client.translate(REQUEST)).toEqual({ ok: false, failure: 'bad_request' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('never exposes the key through serialization', () => {
    const client = new AzureTranslatorClient(CONFIG)
    expect(JSON.stringify(client)).not.toContain(KEY)
    expect(JSON.stringify({ provider: client })).not.toContain(KEY)
  })
})

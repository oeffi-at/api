// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { loadConfig } from './env.js'
import { resolveTranslationConfig } from './translation-config.js'

const SECRET = 'super-secret-azure-key-123'

const BASE = {
  TRANSLATION_ENABLED: 'true',
  AZURE_TRANSLATOR_KEY: SECRET,
  AZURE_TRANSLATOR_REGION: 'westeurope',
}

describe('resolveTranslationConfig', () => {
  it('is disabled by default', () => {
    expect(resolveTranslationConfig({})).toEqual({
      enabled: false,
      reason: 'TRANSLATION_ENABLED is not "true"',
    })
  })

  it('resolves a complete configuration with defaults', () => {
    const result = resolveTranslationConfig(BASE)
    expect(result.enabled).toBe(true)
    if (!result.enabled) return
    expect(result.settings).toMatchObject({
      provider: 'azure',
      sourceLanguage: 'de',
      targetLanguage: 'en',
      batchSize: 25,
      maxCharsPerRun: 20_000,
      maxCharsPerDay: 200_000,
      timeoutMs: 15_000,
      policyVersion: 2,
      historyLookbackDays: 30,
      azure: {
        region: 'westeurope',
        endpoint: 'https://api.cognitive.microsofttranslator.com',
      },
    })
  })

  it('disables translation (without throwing) when the key is missing or blank', () => {
    expect(resolveTranslationConfig({ ...BASE, AZURE_TRANSLATOR_KEY: '  ' })).toEqual({
      enabled: false,
      reason: 'AZURE_TRANSLATOR_KEY is not set',
    })
  })

  it('disables translation for invalid values, never echoing a secret', () => {
    const cases = [
      { TRANSLATION_BATCH_SIZE: 'lots' },
      { TRANSLATION_BATCH_SIZE: '0' },
      { TRANSLATION_MAX_CHARS_PER_RUN: '-5' },
      { TRANSLATION_POLICY_VERSION: '0' },
      { TRANSLATION_PROVIDER: 'deepl' },
      { TRANSLATION_TARGET_LANGUAGE: 'fr' },
      { AZURE_TRANSLATOR_ENDPOINT: 'http://insecure.example' },
      { AZURE_TRANSLATOR_ENDPOINT: 'not a url' },
    ]
    for (const override of cases) {
      const result = resolveTranslationConfig({ ...BASE, ...override })
      expect(result.enabled).toBe(false)
      expect(JSON.stringify(result)).not.toContain(SECRET)
    }
  })

  it('keeps the region optional (global resources)', () => {
    const result = resolveTranslationConfig({ ...BASE, AZURE_TRANSLATOR_REGION: undefined })
    expect(result.enabled && result.settings.azure.region).toBeNull()
  })

  it('never makes the app config itself fail, whatever the translation values', () => {
    expect(() =>
      loadConfig({
        DB_HOST: 'localhost',
        DB_NAME: 'x',
        DB_USER: 'x',
        DB_PASSWORD: 'x',
        TRANSLATION_ENABLED: 'yes please',
        TRANSLATION_BATCH_SIZE: 'many',
        AZURE_TRANSLATOR_ENDPOINT: '::',
      }),
    ).not.toThrow()
  })
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Config } from './env.js'

/**
 * Resolves the machine-translation settings (ADR-0034) from the raw
 * TRANSLATION_* / AZURE_TRANSLATOR_* env values. Never throws: anything
 * missing, incomplete or invalid yields `{ enabled: false, reason }`, which
 * only switches the translation job off — the API and the imports keep
 * running unchanged. Deliberately the opposite of NOTIFY_TRANSPORT's
 * fail-fast (mail-config.ts): a half-configured alarm is worse than none,
 * but a half-configured translation is just no translation, and the German
 * original is always served anyway.
 *
 * `reason` never contains a secret value — only variable names.
 */

export interface TranslationSettings {
  provider: 'azure'
  sourceLanguage: 'de'
  targetLanguage: 'en'
  azure: {
    /** Secret — never log. */
    subscriptionKey: string
    region: string | null
    endpoint: string
  }
  batchSize: number
  maxCharsPerRun: number
  maxCharsPerDay: number
  timeoutMs: number
  policyVersion: number
  historyLookbackDays: number
}

export type TranslationConfigResult =
  { enabled: true; settings: TranslationSettings } | { enabled: false; reason: string }

export const TRANSLATION_DEFAULTS = {
  endpoint: 'https://api.cognitive.microsofttranslator.com',
  batchSize: 25,
  maxCharsPerRun: 20_000,
  maxCharsPerDay: 200_000,
  timeoutMs: 15_000,
  policyVersion: 2,
  historyLookbackDays: 30,
} as const

type RawTranslationEnv = Pick<
  Config,
  | 'TRANSLATION_ENABLED'
  | 'TRANSLATION_PROVIDER'
  | 'TRANSLATION_TARGET_LANGUAGE'
  | 'AZURE_TRANSLATOR_KEY'
  | 'AZURE_TRANSLATOR_REGION'
  | 'AZURE_TRANSLATOR_ENDPOINT'
  | 'TRANSLATION_BATCH_SIZE'
  | 'TRANSLATION_MAX_CHARS_PER_RUN'
  | 'TRANSLATION_MAX_CHARS_PER_DAY'
  | 'TRANSLATION_TIMEOUT_MS'
  | 'TRANSLATION_POLICY_VERSION'
  | 'TRANSLATION_HISTORY_LOOKBACK_DAYS'
>

function blankToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

function parseInteger(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number | string {
  const value = blankToUndefined(raw)
  if (value === undefined) {
    return fallback
  }
  if (!/^\d+$/.test(value)) {
    return `${name} must be an integer`
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return `${name} must be between ${min} and ${max}`
  }
  return parsed
}

export function resolveTranslationConfig(env: RawTranslationEnv): TranslationConfigResult {
  const enabled = blankToUndefined(env.TRANSLATION_ENABLED)
  if (enabled !== 'true') {
    return { enabled: false, reason: 'TRANSLATION_ENABLED is not "true"' }
  }

  const provider = blankToUndefined(env.TRANSLATION_PROVIDER) ?? 'azure'
  if (provider !== 'azure') {
    return { enabled: false, reason: 'TRANSLATION_PROVIDER must be "azure"' }
  }
  const target = blankToUndefined(env.TRANSLATION_TARGET_LANGUAGE) ?? 'en'
  if (target !== 'en') {
    return { enabled: false, reason: 'TRANSLATION_TARGET_LANGUAGE must be "en"' }
  }

  const subscriptionKey = blankToUndefined(env.AZURE_TRANSLATOR_KEY)
  if (!subscriptionKey) {
    return { enabled: false, reason: 'AZURE_TRANSLATOR_KEY is not set' }
  }
  // Optional: required by Azure for regional and multi-service resources,
  // but a global single-service resource works without it. Azure answers a
  // missing-but-required region with 401, which the job logs as `auth`.
  const region = blankToUndefined(env.AZURE_TRANSLATOR_REGION) ?? null

  const endpoint = blankToUndefined(env.AZURE_TRANSLATOR_ENDPOINT) ?? TRANSLATION_DEFAULTS.endpoint
  try {
    const url = new URL(endpoint)
    if (url.protocol !== 'https:') {
      return { enabled: false, reason: 'AZURE_TRANSLATOR_ENDPOINT must use https' }
    }
  } catch {
    return { enabled: false, reason: 'AZURE_TRANSLATOR_ENDPOINT is not a valid URL' }
  }

  const numbers = {
    batchSize: parseInteger(
      'TRANSLATION_BATCH_SIZE',
      env.TRANSLATION_BATCH_SIZE,
      TRANSLATION_DEFAULTS.batchSize,
      1,
      100,
    ),
    maxCharsPerRun: parseInteger(
      'TRANSLATION_MAX_CHARS_PER_RUN',
      env.TRANSLATION_MAX_CHARS_PER_RUN,
      TRANSLATION_DEFAULTS.maxCharsPerRun,
      0,
      10_000_000,
    ),
    maxCharsPerDay: parseInteger(
      'TRANSLATION_MAX_CHARS_PER_DAY',
      env.TRANSLATION_MAX_CHARS_PER_DAY,
      TRANSLATION_DEFAULTS.maxCharsPerDay,
      0,
      100_000_000,
    ),
    timeoutMs: parseInteger(
      'TRANSLATION_TIMEOUT_MS',
      env.TRANSLATION_TIMEOUT_MS,
      TRANSLATION_DEFAULTS.timeoutMs,
      1_000,
      120_000,
    ),
    policyVersion: parseInteger(
      'TRANSLATION_POLICY_VERSION',
      env.TRANSLATION_POLICY_VERSION,
      TRANSLATION_DEFAULTS.policyVersion,
      1,
      1_000_000,
    ),
    historyLookbackDays: parseInteger(
      'TRANSLATION_HISTORY_LOOKBACK_DAYS',
      env.TRANSLATION_HISTORY_LOOKBACK_DAYS,
      TRANSLATION_DEFAULTS.historyLookbackDays,
      1,
      3_650,
    ),
  }
  for (const value of Object.values(numbers)) {
    if (typeof value === 'string') {
      return { enabled: false, reason: value }
    }
  }

  return {
    enabled: true,
    settings: {
      provider: 'azure',
      sourceLanguage: 'de',
      targetLanguage: 'en',
      azure: { subscriptionKey, region, endpoint },
      batchSize: numbers.batchSize as number,
      maxCharsPerRun: numbers.maxCharsPerRun as number,
      maxCharsPerDay: numbers.maxCharsPerDay as number,
      timeoutMs: numbers.timeoutMs as number,
      policyVersion: numbers.policyVersion as number,
      historyLookbackDays: numbers.historyLookbackDays as number,
    },
  }
}

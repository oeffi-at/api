// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { pathToFileURL } from 'node:url'

import {
  runDisruptionTranslationPass,
  UNTRANSLATED_PROVIDERS,
} from '../modules/disruptions/translation/translate-disruptions.js'
import { loadConfig } from '../platform/config/env.js'
import { resolveTranslationConfig } from '../platform/config/translation-config.js'
import { withAdvisoryLock } from '../platform/database/advisory-lock.js'
import { closeDb, createDb } from '../platform/database/db.js'
import { createLogger } from '../platform/logging/logger.js'
import { AzureTranslatorClient } from '../providers/azure-translator/azure-translator-client.js'
import { TRANSLATION_LOCK_KEY } from './translation-lock-keys.js'

/**
 * `pnpm job:translate:disruptions` — machine translation DE → EN of new
 * disruption texts (ADR-0034). Also run by run-frequent-imports.ts right
 * after the imports, as its own isolated step.
 *
 * Disabled or incompletely configured: logs why (never a secret) and
 * returns without touching the database. A provider outage ends the run
 * quietly — translation is enrichment, so it never fails the cronjob.
 *
 * No cache invalidation here, on purpose: a freshly stored translation
 * becomes visible once the short disruptions cache TTL has passed
 * (CACHE_TTL_DISRUPTIONS_SECONDS, default 30 s); until then the German
 * original is shown, which is always correct.
 */
export async function runDisruptionTranslation(): Promise<void> {
  const config = loadConfig()
  const logger = createLogger(config)

  const resolved = resolveTranslationConfig(config)
  if (!resolved.enabled) {
    logger.info({ reason: resolved.reason }, 'machine translation disabled, skipping')
    return
  }
  const { settings } = resolved

  const db = createDb(config, { max: 2 })
  try {
    const outcome = await withAdvisoryLock(db, TRANSLATION_LOCK_KEY, () =>
      runDisruptionTranslationPass({
        db,
        logger,
        provider: new AzureTranslatorClient({
          endpoint: settings.azure.endpoint,
          subscriptionKey: settings.azure.subscriptionKey,
          region: settings.azure.region,
          timeoutMs: settings.timeoutMs,
          maxBytes: config.HTTP_MAX_RESPONSE_BYTES,
          batchSize: settings.batchSize,
        }),
        settings: {
          sourceLanguage: settings.sourceLanguage,
          targetLanguage: settings.targetLanguage,
          policyVersion: settings.policyVersion,
          maxCharsPerRun: settings.maxCharsPerRun,
          maxCharsPerDay: settings.maxCharsPerDay,
          historyLookbackDays: settings.historyLookbackDays,
        },
        mediaUrlPrefix: config.MEDIA_URL_PREFIX,
        // ÖBB wird nie übersetzt (ADR-0042), ob sichtbar oder nicht.
        excludedProviders: [...UNTRANSLATED_PROVIDERS],
      }),
    )
    if (outcome === 'locked') {
      logger.warn('translation run already in progress, aborting now')
    }
  } finally {
    await closeDb(db)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runDisruptionTranslation().catch((err: unknown) => {
    console.error(err)
    process.exitCode = 1
  })
}

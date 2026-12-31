// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import pino from 'pino'
import type { Logger } from 'pino'

import type { Config } from '../config/env.js'

/**
 * Structured JSON logging, low overhead — fits the low-RAM single-process
 * constraint. pino-pretty is only ever used in development (see transport
 * below), never loaded in production.
 *
 * redact strips secrets/PII from log output structurally, per the rebuild
 * plan's explicit "Logs ohne Secrets und unnötige personenbezogene Daten"
 * requirement — not left to per-call-site discipline alone.
 */
export function createLogger(config: Config): Logger {
  return pino({
    level: config.LOG_LEVEL,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'config.DB_PASSWORD',
        '*.password',
        // Der `*.password`-Glob oben deckt einen API-Key nicht ab, und
        // die Mail-Konfiguration (ADR-0022) liegt in einem eigenen Objekt
        // — beide Formen deshalb ausdrücklich benannt.
        '*.apiKey',
        'config.SMTP_PASSWORD',
        'config.BREVO_API_KEY',
        '*.SMTP_PASSWORD',
        '*.BREVO_API_KEY',
        // Azure Translator (ADR-0034) — der Key wird nie absichtlich
        // geloggt; die Pfade sind die strukturelle Absicherung dafür.
        'config.AZURE_TRANSLATOR_KEY',
        '*.AZURE_TRANSLATOR_KEY',
        '*.subscriptionKey',
        '*.*.subscriptionKey',
      ],
      censor: '[redacted]',
    },
    transport:
      config.NODE_ENV === 'development'
        ? {
            target: 'pino-pretty',
            options: { colorize: true, translateTime: 'HH:MM:ss', ignore: 'pid,hostname' },
          }
        : undefined,
  })
}

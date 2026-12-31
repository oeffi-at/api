// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createTransport } from 'nodemailer'

import { safeFetch } from '../http/safe-http-client.js'
import type { MailConfig } from './mail-config.js'

/**
 * Zwei Versandwege, per `NOTIFY_TRANSPORT` umschaltbar (ADR-0022):
 *
 *  - **smtp** — generisch über nodemailer. Funktioniert mit Brevos
 *    SMTP-Relay genauso wie mit jedem anderen Anbieter, kein Lock-in.
 *  - **brevo** — Brevos HTTP-API. Der Ausweg, falls ausgehendes SMTP
 *    nicht möglich ist.
 *
 * Beide Implementierungen dürfen werfen; der Aufrufer (notifier.ts) fängt
 * das ab — eine nicht zustellbare Benachrichtigung darf niemals den
 * Vorgang beschädigen, über den sie berichtet.
 */
export interface MailMessage {
  subject: string
  text: string
}

export interface MailTransport {
  send(message: MailMessage): Promise<void>
}

/** Ein einzelner Zustellversuch: eine Mail doppelt zu schicken ist schlimmer als eine zu verlieren. */
const SEND_TIMEOUT_MS = 15_000

function createSmtpTransport(
  config: Extract<MailConfig, { NOTIFY_TRANSPORT: 'smtp' }>,
): MailTransport {
  const transport = createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure: config.SMTP_SECURE,
    auth: { user: config.SMTP_USER, pass: config.SMTP_PASSWORD },
    connectionTimeout: SEND_TIMEOUT_MS,
    greetingTimeout: SEND_TIMEOUT_MS,
    socketTimeout: SEND_TIMEOUT_MS,
  })

  return {
    async send(message: MailMessage): Promise<void> {
      await transport.sendMail({
        from: config.NOTIFY_MAIL_FROM,
        to: config.NOTIFY_MAIL_TO,
        subject: message.subject,
        text: message.text,
      })
    },
  }
}

function createBrevoTransport(
  config: Extract<MailConfig, { NOTIFY_TRANSPORT: 'brevo' }>,
  fetchImpl: typeof fetch = fetch,
): MailTransport {
  // Wie überall: die Allowlist wird aus der konfigurierten URL abgeleitet,
  // nicht fest verdrahtet (Muster aus providers/wiener-linien/wl-client.ts).
  const host = new URL(config.BREVO_API_URL).hostname

  return {
    async send(message: MailMessage): Promise<void> {
      const result = await safeFetch(
        config.BREVO_API_URL,
        {
          method: 'POST',
          headers: {
            'api-key': config.BREVO_API_KEY,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({
            sender: { email: config.NOTIFY_MAIL_FROM },
            to: config.NOTIFY_MAIL_TO.map((email) => ({ email })),
            subject: message.subject,
            textContent: message.text,
          }),
          allowedHosts: [host],
          connectTimeoutMs: SEND_TIMEOUT_MS,
          totalTimeoutMs: SEND_TIMEOUT_MS,
          maxBytes: 64 * 1024,
          // POST /v3/smtp/email ist nicht idempotent — ein Retry nach einem
          // Timeout könnte dieselbe Mail ein zweites Mal zustellen.
          maxRetries: 0,
        },
        fetchImpl,
      )

      if (result === null) {
        throw new Error('brevo api rejected the request or was unreachable')
      }
    },
  }
}

export function createMailTransport(
  config: MailConfig,
  fetchImpl: typeof fetch = fetch,
): MailTransport {
  return config.NOTIFY_TRANSPORT === 'smtp'
    ? createSmtpTransport(config)
    : createBrevoTransport(config, fetchImpl)
}

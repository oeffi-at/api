// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from 'zod'

/**
 * Konfiguration der Betriebs-Benachrichtigungen (ADR-0022).
 *
 * Bewusst ein **eigenes** Schema statt eines Anbaus an
 * platform/config/env.ts — dieselbe Begründung wie bei
 * modules/disruptions/legacy-migration/legacy-mysql-config.ts: die Felder
 * von `env.ts` sind für jeden Prozess Pflicht, und weder der API-Prozess
 * noch ein Importjob darf eine neue verpflichtende Mail-Abhängigkeit
 * bekommen.
 *
 * Ist `NOTIFY_TRANSPORT` nicht gesetzt, liefert `loadMailConfig()` `null`
 * und die gesamte Benachrichtigung ist aus. Ist der Transport gesetzt,
 * fehlen aber Pflichtfelder, wird **hart abgebrochen** statt still nichts
 * zu tun (Muster von `LEGACY_API_BASE` in env.ts): eine halb konfigurierte
 * Alarmierung ist schlimmer als gar keine, weil man sich auf sie verlässt.
 */

const recipientList = z
  .string()
  .min(1)
  .transform((v) =>
    v
      .split(',')
      .map((address) => address.trim())
      .filter((address) => address.length > 0),
  )
  .refine((list) => list.length > 0, { message: 'must contain at least one address' })

const smtpSchema = z.object({
  NOTIFY_TRANSPORT: z.literal('smtp'),
  NOTIFY_MAIL_FROM: z.string().min(1),
  NOTIFY_MAIL_TO: recipientList,
  NOTIFY_MIN_INTERVAL_MINUTES: z.coerce.number().int().min(0).default(360),
  SMTP_HOST: z.string().min(1),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_USER: z.string().min(1),
  SMTP_PASSWORD: z.string().min(1),
  // Kein z.coerce.boolean() — Boolean("false") ist true (siehe DB_SSL in
  // platform/config/env.ts). `true` = implizites TLS (Port 465), `false` =
  // STARTTLS (Port 587, der übliche Fall bei Brevo).
  SMTP_SECURE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
})

const brevoSchema = z.object({
  NOTIFY_TRANSPORT: z.literal('brevo'),
  NOTIFY_MAIL_FROM: z.string().min(1),
  NOTIFY_MAIL_TO: recipientList,
  NOTIFY_MIN_INTERVAL_MINUTES: z.coerce.number().int().min(0).default(360),
  BREVO_API_KEY: z.string().min(1),
  BREVO_API_URL: z.string().url().default('https://api.brevo.com/v3/smtp/email'),
})

const mailSchema = z.discriminatedUnion('NOTIFY_TRANSPORT', [smtpSchema, brevoSchema])

export type MailConfig = z.infer<typeof mailSchema>

export function loadMailConfig(source: NodeJS.ProcessEnv = process.env): MailConfig | null {
  const transport = source.NOTIFY_TRANSPORT?.trim()
  if (!transport) {
    return null
  }

  const result = mailSchema.safeParse(source)
  if (!result.success) {
    throw new Error(
      `Invalid notification configuration (NOTIFY_TRANSPORT=${transport}):\n${result.error.issues
        .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
        .join('\n')}`,
    )
  }
  return result.data
}

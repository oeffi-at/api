// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { loadMailConfig } from './mail-config.js'

const SMTP_ENV = {
  NOTIFY_TRANSPORT: 'smtp',
  NOTIFY_MAIL_FROM: 'alerts@example.at',
  NOTIFY_MAIL_TO: 'ops@example.at',
  SMTP_HOST: 'smtp-relay.brevo.com',
  SMTP_USER: 'user',
  SMTP_PASSWORD: 'secret',
}

const BREVO_ENV = {
  NOTIFY_TRANSPORT: 'brevo',
  NOTIFY_MAIL_FROM: 'alerts@example.at',
  NOTIFY_MAIL_TO: 'ops@example.at',
  BREVO_API_KEY: 'xkeysib-test',
}

describe('loadMailConfig', () => {
  it('is off unless a transport is named', () => {
    expect(loadMailConfig({})).toBeNull()
    expect(loadMailConfig({ NOTIFY_TRANSPORT: '   ' })).toBeNull()
  })

  it('ignores a stray SMTP_HOST when no transport is set', () => {
    expect(loadMailConfig({ SMTP_HOST: 'smtp.example.at' })).toBeNull()
  })

  // Wichtiger als es aussieht: eine halb konfigurierte Alarmierung ist
  // schlimmer als gar keine, weil man sich darauf verlaesst.
  it('fails loudly instead of silently doing nothing when half configured', () => {
    expect(() => loadMailConfig({ NOTIFY_TRANSPORT: 'smtp' })).toThrow(
      /Invalid notification configuration/,
    )
    expect(() => loadMailConfig({ ...SMTP_ENV, SMTP_PASSWORD: '' })).toThrow(/SMTP_PASSWORD/)
    expect(() => loadMailConfig({ ...BREVO_ENV, BREVO_API_KEY: undefined })).toThrow(
      /BREVO_API_KEY/,
    )
  })

  it('rejects an unknown transport name', () => {
    expect(() => loadMailConfig({ ...SMTP_ENV, NOTIFY_TRANSPORT: 'sendmail' })).toThrow()
  })

  it('reads a full smtp configuration with its defaults', () => {
    const config = loadMailConfig(SMTP_ENV)

    expect(config).toMatchObject({
      NOTIFY_TRANSPORT: 'smtp',
      SMTP_PORT: 587,
      SMTP_SECURE: false,
      NOTIFY_MIN_INTERVAL_MINUTES: 360,
    })
  })

  it('does not treat the string "false" as true for SMTP_SECURE', () => {
    expect(loadMailConfig({ ...SMTP_ENV, SMTP_SECURE: 'false' })).toMatchObject({
      SMTP_SECURE: false,
    })
    expect(loadMailConfig({ ...SMTP_ENV, SMTP_SECURE: 'true' })).toMatchObject({
      SMTP_SECURE: true,
    })
  })

  it('reads a brevo configuration and defaults the api url', () => {
    expect(loadMailConfig(BREVO_ENV)).toMatchObject({
      NOTIFY_TRANSPORT: 'brevo',
      BREVO_API_URL: 'https://api.brevo.com/v3/smtp/email',
    })
  })

  it('splits and trims the recipient list', () => {
    expect(
      loadMailConfig({ ...SMTP_ENV, NOTIFY_MAIL_TO: ' a@example.at , b@example.at ,' }),
    ).toMatchObject({ NOTIFY_MAIL_TO: ['a@example.at', 'b@example.at'] })
  })

  it('rejects a recipient list that is only separators', () => {
    expect(() => loadMailConfig({ ...SMTP_ENV, NOTIFY_MAIL_TO: ' , , ' })).toThrow(/NOTIFY_MAIL_TO/)
  })
})

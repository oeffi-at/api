// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest'

import { createMailTransport } from './mail-transport.js'
import { loadMailConfig } from './mail-config.js'

const BREVO_ENV = {
  NOTIFY_TRANSPORT: 'brevo',
  NOTIFY_MAIL_FROM: 'alerts@example.at',
  NOTIFY_MAIL_TO: 'ops@example.at,second@example.at',
  BREVO_API_KEY: 'xkeysib-test',
  BREVO_API_URL: 'https://api.brevo.example/v3/smtp/email',
}

function brevoTransport(fetchImpl: typeof fetch) {
  const config = loadMailConfig(BREVO_ENV)
  if (!config) throw new Error('fixture is misconfigured')
  return createMailTransport(config, fetchImpl)
}

describe('brevo transport', () => {
  it('posts the message with the api key and every recipient', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 201 }))

    await brevoTransport(fetchImpl as unknown as typeof fetch).send({
      subject: 'Betreff',
      text: 'Inhalt',
    })

    const [, init] = fetchImpl.mock.calls[0] as [URL, RequestInit]
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>)['api-key']).toBe('xkeysib-test')
    expect(JSON.parse(init.body as string)).toEqual({
      sender: { email: 'alerts@example.at' },
      to: [{ email: 'ops@example.at' }, { email: 'second@example.at' }],
      subject: 'Betreff',
      textContent: 'Inhalt',
    })
  })

  it('throws when brevo rejects the request, so the caller can log it', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('nope', { status: 401 }))

    await expect(
      brevoTransport(fetchImpl as unknown as typeof fetch).send({ subject: 's', text: 't' }),
    ).rejects.toThrow(/brevo/)
  })

  // Ein Retry koennte dieselbe Mail ein zweites Mal zustellen — POST
  // /v3/smtp/email ist nicht idempotent.
  it('never retries a send', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('network down'))

    await expect(
      brevoTransport(fetchImpl as unknown as typeof fetch).send({ subject: 's', text: 't' }),
    ).rejects.toThrow()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  // safeFetch prueft die Allowlist auf jedem Redirect-Hop — auch fuer den
  // Mailversand, der sonst an einen fremden Host umgelenkt werden koennte.
  it('refuses to follow a redirect off the configured host', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } }),
      )

    await expect(
      brevoTransport(fetchImpl as unknown as typeof fetch).send({ subject: 's', text: 't' }),
    ).rejects.toThrow()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { loadConfig } from './env.js'

const validEnv = {
  DB_HOST: 'localhost',
  DB_NAME: 'oeffi_api',
  DB_USER: 'oeffi_api',
  DB_PASSWORD: 'secret',
}

describe('loadConfig', () => {
  describe('PUBLIC_API_URL', () => {
    // Hinter einem Proxy kann die Anfrage als http:// ankommen; aus der
    // Request-URL abgeleitet begänne der rel="self"-Link der Feeds mit http://.
    it('defaults to the live API origin, like PUBLIC_SITE_URL', () => {
      expect(loadConfig(validEnv).PUBLIC_API_URL).toBe('https://api-next.xn--ffi-rna.at')
    })

    it('keeps a configured value', () => {
      expect(
        loadConfig({ ...validEnv, PUBLIC_API_URL: 'http://localhost:3000' }).PUBLIC_API_URL,
      ).toBe('http://localhost:3000')
    })
  })

  describe('REDIS_URL', () => {
    it('is undefined when unset — the cache is opt-in (ADR-0021)', () => {
      expect(loadConfig(validEnv).REDIS_URL).toBeUndefined()
    })

    // Ein leerer Wert muss "kein Cache" bedeuten, nicht "Start abbrechen":
    // ci.yml neutralisiert die auf Job-Ebene gesetzte Variable fuer den
    // Lauf *ohne* Cache genau so (GitHub Actions kann eine Variable
    // schrittweise nur ueberschreiben, nicht entfernen), und ein
    // `REDIS_URL=` in einer .env darf den Prozess nicht am Start hindern.
    it('treats an empty or blank value as unset rather than failing', () => {
      expect(loadConfig({ ...validEnv, REDIS_URL: '' }).REDIS_URL).toBeUndefined()
      expect(loadConfig({ ...validEnv, REDIS_URL: '   ' }).REDIS_URL).toBeUndefined()
    })

    it('trims a configured value', () => {
      expect(loadConfig({ ...validEnv, REDIS_URL: '  redis://localhost:6379  ' }).REDIS_URL).toBe(
        'redis://localhost:6379',
      )
    })

    it('keeps the unix socket form intact', () => {
      const raw = 'unix:/tmp/redis/redis.sock'
      expect(loadConfig({ ...validEnv, REDIS_URL: raw }).REDIS_URL).toBe(raw)
    })
  })

  it('parses a valid environment and applies documented defaults', () => {
    const config = loadConfig(validEnv)

    expect(config.NODE_ENV).toBe('development')
    expect(config.PORT).toBe(3000)
    expect(config.LOG_LEVEL).toBe('info')
    expect(config.DB_PORT).toBe(5432)
    expect(config.DB_SSL).toBe(true)
    expect(config.DB_POOL_MAX).toBe(5)
    expect(config.DB_STATEMENT_TIMEOUT_MS).toBe(30_000)
    expect(config.DB_HOST).toBe('localhost')
  })

  it('shows ÖBB by default; OEBB_ENABLED=false stays an opt-out (ADR-0042)', () => {
    expect(loadConfig(validEnv).OEBB_ENABLED).toBe(true)
    expect(loadConfig({ ...validEnv, OEBB_ENABLED: 'false' }).OEBB_ENABLED).toBe(false)
  })

  it('throws a readable error when a required variable is missing', () => {
    const { DB_HOST: _omit, ...withoutDbHost } = validEnv

    expect(() => loadConfig(withoutDbHost)).toThrow(/DB_HOST/)
  })

  it('rejects an invalid PORT value', () => {
    expect(() => loadConfig({ ...validEnv, PORT: 'not-a-number' })).toThrow(/PORT/)
  })

  it('rejects a negative PORT value', () => {
    expect(() => loadConfig({ ...validEnv, PORT: '-1' })).toThrow(/PORT/)
  })

  it('coerces boolean-like strings for DB_SSL', () => {
    expect(loadConfig({ ...validEnv, DB_SSL: 'false' }).DB_SSL).toBe(false)
  })

  it('defaults TRUSTED_PROXY_IPS to loopback and private space only', () => {
    const trusted = loadConfig(validEnv).TRUSTED_PROXY_IPS

    expect(trusted).toContain('127.0.0.0/8')
    expect(trusted).toContain('10.0.0.0/8')
    // No public range may be believed by default — that is the whole point
    // of the trust boundary in platform/security/client-ip.ts.
    expect(trusted).not.toContain('0.0.0.0/0')
  })

  it('parses an explicit TRUSTED_PROXY_IPS list', () => {
    const trusted = loadConfig({
      ...validEnv,
      TRUSTED_PROXY_IPS: '203.0.113.7, 10.0.0.0/8',
    }).TRUSTED_PROXY_IPS

    expect(trusted).toEqual(['203.0.113.7', '10.0.0.0/8'])
  })

  it('includes the Azure Blob Storage host Wiener Linien moved its newsList "Skizze" graphics to in the default MEDIA_ALLOWED_HOSTS', () => {
    expect(loadConfig(validEnv).MEDIA_ALLOWED_HOSTS).toContain(
      'stwlciptstruct828prod.blob.core.windows.net',
    )
  })
})

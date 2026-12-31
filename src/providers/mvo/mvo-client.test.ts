// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  MvoClient,
  checkLicense,
  hasNewVersion,
  mvoClientFromConfig,
  versionForYear,
} from './mvo-client.js'
import type { MvoClientConfig, MvoDataSet } from './mvo-client.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const catalogJson = readFileSync(path.join(__dirname, 'fixtures', 'mvo_catalog.json'), 'utf-8')

const PASSWORD = 'mvo-password-do-not-log'
const TOKEN = 'mvo-token-do-not-log'
const CONFIG: MvoClientConfig = {
  username: 'oeffi-betrieb',
  password: PASSWORD,
  requestTimeoutMs: 200,
  maxResponseBytes: 1024 * 1024,
  downloadTimeoutMs: 1000,
  maxDownloadBytes: 1024,
}

const TOKEN_URL =
  'https://user.mobilitaetsverbuende.at/auth/realms/dbp-public/protocol/openid-connect/token'

function json(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** A fake platform: routes by URL, records every request. */
function platform(routes: Record<string, () => Response>) {
  return vi.fn(async (input: Parameters<typeof fetch>[0], _init?: RequestInit) => {
    const url = String(input instanceof URL ? input.toString() : input)
    const route = Object.keys(routes).find((prefix) => url.startsWith(prefix))
    if (route === undefined) return new Response('not found', { status: 404 })
    return routes[route]!()
  })
}

let dir: string | null = null
afterEach(() => {
  if (dir !== null) rmSync(dir, { recursive: true, force: true })
  dir = null
})
function tempFile(): string {
  dir = mkdtempSync(path.join(tmpdir(), 'mvo-'))
  return path.join(dir, 'feed.zip')
}

describe('MvoClient.listDataSets', () => {
  it('reads the public catalog with the required parameter and no credentials', async () => {
    const fetchImpl = platform({
      'https://data.mobilitaetsverbuende.at/api/public/v1/data-sets': () => json(catalogJson),
    })
    const result = await new MvoClient(CONFIG, fetchImpl).listDataSets()

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value[0]).toMatchObject({
      id: '52',
      licenseId: '1',
      activeVersions: [
        { year: '2026', versionId: '29001' },
        {
          year: '2027',
          versionId: '30512',
          fileName: '20261219-0002_gtfs_vor_2027.zip',
          sizeBytes: 136_000_000,
        },
      ],
    })
    // Station register as the platform listed it on 20.12.2026.
    const stations = result.value.find((set) => set.id === '46')
    expect(stations && versionForYear(stations, '2027')).toMatchObject({
      versionId: '30514',
      created: '2026-12-20T04:10:31.184Z',
    })
    const [url, init] = fetchImpl.mock.calls[0] as [URL, RequestInit]
    expect(String(url)).toBe(
      'https://data.mobilitaetsverbuende.at/api/public/v1/data-sets?tagFilterModeInclusive=true',
    )
    expect(JSON.stringify(init)).not.toContain(PASSWORD)
    expect(JSON.stringify(init)).not.toContain('Authorization')
  })

  it('reports a changed catalog shape as invalid_response', async () => {
    const fetchImpl = platform({
      'https://data.mobilitaetsverbuende.at/': () => json({ items: [] }),
    })
    expect(await new MvoClient(CONFIG, fetchImpl).listDataSets()).toEqual({
      ok: false,
      failure: 'invalid_response',
    })
  })

  it('maps 5xx to server_error', async () => {
    const fetchImpl = platform({
      'https://data.mobilitaetsverbuende.at/': () => new Response('down', { status: 503 }),
    })
    const client = new MvoClient(CONFIG, fetchImpl)
    expect(await client.listDataSets()).toMatchObject({ ok: false, failure: 'server_error' })
  }, 10_000)
})

describe('MvoClient.downloadFile', () => {
  it('fetches a fresh token, then streams the file with it', async () => {
    const fetchImpl = platform({
      [TOKEN_URL]: () => json({ access_token: TOKEN, expires_in: 300 }),
      'https://data.mobilitaetsverbuende.at/api/public/v1/data-sets/52/2027/file': () =>
        new Response('PK-zip-bytes', { status: 200 }),
    })
    const file = tempFile()

    const result = await new MvoClient(CONFIG, fetchImpl).downloadFile('52', '2027', file)

    expect(result).toEqual({ ok: true, value: { bytes: 12 } })
    expect(readFileSync(file, 'utf-8')).toBe('PK-zip-bytes')
    const [tokenUrl, tokenInit] = fetchImpl.mock.calls[0] as [URL, RequestInit]
    expect(String(tokenUrl)).toBe(TOKEN_URL)
    expect(tokenInit.method).toBe('POST')
    const form = new URLSearchParams(String(tokenInit.body))
    expect(form.get('grant_type')).toBe('password')
    expect(form.get('client_id')).toBe('dbp-public-ui')
    expect(form.get('username')).toBe('oeffi-betrieb')
    const [, fileInit] = fetchImpl.mock.calls[1] as [URL, RequestInit]
    expect((fileInit.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`)
  })

  it('reports a rejected password as auth without echoing it', async () => {
    const fetchImpl = platform({
      [TOKEN_URL]: () => json({ error: 'invalid_grant' }, 401),
    })
    const result = await new MvoClient(CONFIG, fetchImpl).downloadFile('52', '2027', tempFile())

    expect(result).toEqual({ ok: false, failure: 'auth', status: 401 })
    expect(JSON.stringify(result)).not.toContain(PASSWORD)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('treats Keycloak 400 at the token endpoint as auth', async () => {
    const fetchImpl = platform({ [TOKEN_URL]: () => json({ error: 'invalid_grant' }, 400) })
    expect(
      await new MvoClient(CONFIG, fetchImpl).downloadFile('52', '2027', tempFile()),
    ).toMatchObject({ ok: false, failure: 'auth' })
  })

  it('reports 403 on the file (licence not accepted) as auth', async () => {
    const fetchImpl = platform({
      [TOKEN_URL]: () => json({ access_token: TOKEN }),
      'https://data.mobilitaetsverbuende.at/': () => new Response('', { status: 403 }),
    })
    expect(await new MvoClient(CONFIG, fetchImpl).downloadFile('52', '2027', tempFile())).toEqual({
      ok: false,
      failure: 'auth',
      status: 403,
    })
  })

  it('stops a file above the byte cap', async () => {
    const fetchImpl = platform({
      [TOKEN_URL]: () => json({ access_token: TOKEN }),
      'https://data.mobilitaetsverbuende.at/': () => new Response('x'.repeat(2048)),
    })
    expect(await new MvoClient(CONFIG, fetchImpl).downloadFile('52', '2027', tempFile())).toEqual({
      ok: false,
      failure: 'too_large',
    })
  })

  it('does not follow a redirect that would carry the token elsewhere', async () => {
    const fetchImpl = platform({
      [TOKEN_URL]: () => json({ access_token: TOKEN }),
      'https://data.mobilitaetsverbuende.at/': () =>
        new Response(null, { status: 302, headers: { location: 'https://evil.example/x' } }),
    })
    const result = await new MvoClient(CONFIG, fetchImpl).downloadFile('52', '2027', tempFile())

    expect(result).toMatchObject({ ok: false, failure: 'blocked' })
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).not.toContain('https://evil.example/x')
  })

  it('refuses ids that are not plain numbers before any request', async () => {
    const fetchImpl = platform({})
    const client = new MvoClient(CONFIG, fetchImpl)
    expect(await client.downloadFile('52/../../x', '2027', tempFile())).toEqual({
      ok: false,
      failure: 'blocked',
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('licence (ADR-0057 L5)', () => {
  const LATEST = {
    id: '2',
    name: 'Juni 2022 Final',
    created: '2022-06-20T08:37:33.649Z',
    lastModified: '2022-06-20T08:40:23.591Z',
    startDate: '2022-06-20T08:40:23.498Z',
    endDate: null,
    licenseTextFileDE: { originalName: 'Lizenzvereinbarung_DBP_v1.1.pdf', size: '338879' },
  }

  it('rejects a latest licence version without endDate', async () => {
    const { endDate: _omitted, ...withoutEnd } = LATEST
    const fetchImpl = platform({
      'https://data.mobilitaetsverbuende.at/api/public/v1/licenses/1/versions/latest': () =>
        json(withoutEnd),
    })
    const client = new MvoClient(CONFIG, fetchImpl)

    const latest = await client.latestLicenseVersion('1')

    expect(latest).toMatchObject({ ok: false, failure: 'invalid_response' })
  })

  it('reads the latest licence version publicly and the accepted ones with a token', async () => {
    const fetchImpl = platform({
      [TOKEN_URL]: () => json({ access_token: TOKEN }),
      'https://data.mobilitaetsverbuende.at/api/public/v1/licenses/1/versions/latest': () =>
        json(LATEST),
      'https://data.mobilitaetsverbuende.at/api/public/v1/licenses/1/agreements': () =>
        json([{ created: '2026-12-20T21:51:37.823Z', licenseVersion: LATEST }]),
    })
    const client = new MvoClient(CONFIG, fetchImpl)

    const latest = await client.latestLicenseVersion('1')
    const accepted = await client.acceptedLicenseVersions('1')

    expect(latest).toEqual({ ok: true, value: { id: '2', name: 'Juni 2022 Final', endDate: null } })
    expect(accepted).toEqual({ ok: true, value: ['2'] })
    expect(checkLicense(latest.ok ? latest.value : LATEST, ['2'])).toEqual({ ok: true })
  })

  it('stops on a new version, an end date or a missing acceptance', () => {
    expect(checkLicense({ id: '3', name: null, endDate: null }, ['2', '3'])).toEqual({
      ok: false,
      reason: 'new_version',
    })
    expect(checkLicense({ id: '2', name: null, endDate: '2027-01-01T00:00:00Z' }, ['2'])).toEqual({
      ok: false,
      reason: 'version_ended',
    })
    expect(checkLicense({ id: '2', name: null, endDate: null }, [])).toEqual({
      ok: false,
      reason: 'not_accepted',
    })
  })
})

describe('versionForYear / hasNewVersion', () => {
  const set: MvoDataSet = {
    id: '52',
    name: 'VOR',
    active: true,
    licenseId: '1',
    activeVersions: [
      {
        year: '2026',
        versionId: '1',
        created: '2026-03-12T00:00:00Z',
        fileName: 'a',
        sizeBytes: 1,
      },
      {
        year: '2027',
        versionId: '7',
        created: '2026-12-18T00:00:00Z',
        fileName: 'b',
        sizeBytes: 1,
      },
      {
        year: '2027',
        versionId: '8',
        created: '2026-12-19T00:00:00Z',
        fileName: 'c',
        sizeBytes: 1,
      },
    ],
  }

  it('picks the newest file of the asked year, not of the newest year', () => {
    expect(versionForYear(set, '2027')?.versionId).toBe('8')
    expect(versionForYear(set, '2026')?.versionId).toBe('1')
    expect(versionForYear(set, '2028')).toBeNull()
  })

  it('downloads only when the version id changed', () => {
    expect(hasNewVersion(set, '2027', '8')).toBe(false)
    expect(hasNewVersion(set, '2027', '7')).toBe(true)
    expect(hasNewVersion(set, '2027', null)).toBe(true)
    expect(hasNewVersion(set, '2028', null)).toBe(false)
  })
})

describe('mvoClientFromConfig', () => {
  const limits = { TIMETABLE_DOWNLOAD_TIMEOUT_MS: 1000, TIMETABLE_MAX_DOWNLOAD_BYTES: 1024 }

  it('stays off without both credentials', () => {
    expect(mvoClientFromConfig({ ...limits })).toBeNull()
    expect(mvoClientFromConfig({ ...limits, MVO_USERNAME: 'a' })).toBeNull()
    expect(mvoClientFromConfig({ ...limits, MVO_USERNAME: ' ', MVO_PASSWORD: 'p' })).toBeNull()
  })

  it('builds a client that keeps the password out of its serialised form', () => {
    const client = mvoClientFromConfig({ ...limits, MVO_USERNAME: 'a', MVO_PASSWORD: PASSWORD })
    expect(client).toBeInstanceOf(MvoClient)
    expect(JSON.stringify(client)).not.toContain(PASSWORD)
  })
})

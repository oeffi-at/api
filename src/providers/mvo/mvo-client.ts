// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from 'zod'

import { safeDownloadToFile, safeFetchWithOutcome } from '../../platform/http/safe-http-client.js'
import type { SafeFetchFailure } from '../../platform/http/safe-http-client.js'

/**
 * Download client for the data platform of the Mobilitätsverbünde Österreich
 * (ADR-0057). Three steps, all through the safe
 * HTTP client (ADR-0019):
 *
 * 1. Catalog: `GET /api/public/v1/data-sets?tagFilterModeInclusive=true`,
 *    public, no login. Without the parameter the platform answers 400.
 * 2. Token: Keycloak password grant at `user.mobilitaetsverbuende.at`
 *    (realm `dbp-public`, client `dbp-public-ui`). The token lives 300 s,
 *    so one is fetched right before each file.
 * 3. File: `GET /api/public/v1/data-sets/{id}/{year}/file` with the token.
 *    No ETag, no Last-Modified, no ranges (measured 2026-12-20): whether a
 *    file changed is known only from `dataSetVersion.id` in the catalog, so
 *    callers compare that id before downloading.
 *
 * Username, password and token stay private to this instance: they are
 * never logged, returned or put into an error.
 */

export const MVO_DATA_HOST = 'data.mobilitaetsverbuende.at'
export const MVO_AUTH_HOST = 'user.mobilitaetsverbuende.at'
/** Pinned here, not derived from a configured URL (same rule as the timetable feed profiles). */
export const MVO_ALLOWED_HOSTS: readonly string[] = [MVO_DATA_HOST, MVO_AUTH_HOST]

const CATALOG_URL = `https://${MVO_DATA_HOST}/api/public/v1/data-sets?tagFilterModeInclusive=true`
const TOKEN_URL = `https://${MVO_AUTH_HOST}/auth/realms/dbp-public/protocol/openid-connect/token`
const CLIENT_ID = 'dbp-public-ui'

export interface MvoClientConfig {
  /** Secret. */
  username: string
  /** Secret. */
  password: string
  /** Timeout for the catalog and the token request. */
  requestTimeoutMs: number
  /** Byte cap for the catalog and the token answer. */
  maxResponseBytes: number
  downloadTimeoutMs: number
  maxDownloadBytes: number
}

export type MvoFailure =
  /** 400/401/403 at the token endpoint or 401/403 on a file: account, password or licence not accepted. */
  | 'auth'
  | 'not_found'
  | 'rate_limited'
  | 'server_error'
  | 'timeout'
  | 'network'
  | 'too_large'
  | 'invalid_response'
  /** Host not allowed, bad URL or a redirect: configuration or a changed platform. */
  | 'blocked'

export type MvoResult<T> =
  { ok: true; value: T } | { ok: false; failure: MvoFailure; status?: number }

export interface MvoDataSetVersion {
  /** Timetable year as the platform names it (`2027` covers 13.12.2026–11.12.2027). */
  year: string
  /** Changes with every new file; the only change signal the platform gives. */
  versionId: string
  created: string
  fileName: string
  sizeBytes: number
}

export interface MvoDataSet {
  id: string
  name: string
  active: boolean
  licenseId: string | null
  activeVersions: MvoDataSetVersion[]
}

const versionSchema = z.object({
  year: z.coerce.string(),
  dataSetVersion: z.object({
    id: z.coerce.string(),
    created: z.string(),
    file: z.object({ originalName: z.string(), size: z.coerce.number().int().nonnegative() }),
    deleted: z.boolean().optional(),
  }),
})

const dataSetSchema = z.object({
  id: z.coerce.string(),
  nameDe: z.string().nullish(),
  nameEn: z.string().nullish(),
  active: z.boolean(),
  license: z.object({ id: z.coerce.string() }).nullish(),
  activeVersions: z.array(versionSchema).default([]),
})

const catalogSchema = z.array(dataSetSchema)

const tokenSchema = z.object({ access_token: z.string().min(1) })

const licenseVersionSchema = z.object({
  id: z.coerce.string(),
  name: z.string().nullish(),
  startDate: z.string().nullish(),
  endDate: z.string().nullish(),
})

// The latest version must state its end explicitly (null = still running):
// a response without endDate is not proof that the licence still holds.
const latestLicenseVersionSchema = licenseVersionSchema.extend({
  endDate: z.string().nullable(),
})

const agreementsSchema = z.array(z.object({ licenseVersion: licenseVersionSchema }))

export interface MvoLicenseVersion {
  id: string
  name: string | null
  endDate: string | null
}

function classify(
  failure: SafeFetchFailure,
  step: 'token' | 'file' | 'catalog',
): {
  ok: false
  failure: MvoFailure
  status?: number
} {
  switch (failure.reason) {
    case 'timeout':
      return { ok: false, failure: 'timeout' }
    case 'network':
      return { ok: false, failure: 'network' }
    case 'too_large':
      return { ok: false, failure: 'too_large' }
    case 'invalid_url':
    case 'blocked':
    case 'redirect':
      return { ok: false, failure: 'blocked' }
    case 'http_status': {
      const status = failure.status ?? 0
      // Keycloak answers a wrong password with 400 invalid_grant / 401.
      if (status === 401 || status === 403 || (step === 'token' && status === 400)) {
        return { ok: false, failure: 'auth', status }
      }
      if (status === 404) return { ok: false, failure: 'not_found', status }
      if (status === 429) return { ok: false, failure: 'rate_limited', status }
      if (status >= 500) return { ok: false, failure: 'server_error', status }
      return { ok: false, failure: 'invalid_response', status }
    }
  }
}

function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf-8')) as unknown
  } catch {
    return undefined
  }
}

/** Data set ids and years are digits only; anything else never reaches a URL. */
function isPlainNumber(value: string): boolean {
  return /^\d{1,6}$/.test(value)
}

export class MvoClient {
  readonly #config: MvoClientConfig
  readonly #fetchImpl: typeof fetch

  constructor(config: MvoClientConfig, fetchImpl: typeof fetch = fetch) {
    this.#config = config
    this.#fetchImpl = fetchImpl
  }

  /** The public catalog; needs no login. */
  async listDataSets(): Promise<MvoResult<MvoDataSet[]>> {
    const result = await this.#getJson(CATALOG_URL, null)
    if (!result.ok) return result
    const parsed = catalogSchema.safeParse(result.value)
    if (!parsed.success) return { ok: false, failure: 'invalid_response' }
    return {
      ok: true,
      value: parsed.data.map((set) => ({
        id: set.id,
        name: set.nameDe ?? set.nameEn ?? set.id,
        active: set.active,
        licenseId: set.license?.id ?? null,
        activeVersions: set.activeVersions
          .filter((v) => v.dataSetVersion.deleted !== true)
          .map((v) => ({
            year: v.year,
            versionId: v.dataSetVersion.id,
            created: v.dataSetVersion.created,
            fileName: v.dataSetVersion.file.originalName,
            sizeBytes: v.dataSetVersion.file.size,
          })),
      })),
    }
  }

  /**
   * Streams the file of one data set and year into `filePath`, with a fresh
   * token. On failure the file content is undefined (safeDownloadToFile).
   */
  async downloadFile(
    dataSetId: string,
    year: string,
    filePath: string,
  ): Promise<MvoResult<{ bytes: number }>> {
    if (!isPlainNumber(dataSetId) || !isPlainNumber(year)) {
      return { ok: false, failure: 'blocked' }
    }
    const token = await this.#token()
    if (!token.ok) return token
    const outcome = await safeDownloadToFile(
      `https://${MVO_DATA_HOST}/api/public/v1/data-sets/${dataSetId}/${year}/file`,
      filePath,
      {
        allowedHosts: [MVO_DATA_HOST],
        connectTimeoutMs: this.#config.requestTimeoutMs,
        totalTimeoutMs: this.#config.downloadTimeoutMs,
        maxBytes: this.#config.maxDownloadBytes,
        // A redirect would carry the token to wherever it points.
        maxRedirects: 0,
        // The token expires after 300 s; a retry after a long failed
        // transfer would only fail with 401.
        maxRetries: 0,
        headers: { Authorization: `Bearer ${token.value}` },
      },
      this.#fetchImpl,
    )
    if (!outcome.ok) return classify(outcome, 'file')
    if (outcome.notModified) return { ok: false, failure: 'invalid_response', status: 304 }
    return { ok: true, value: { bytes: outcome.bytes } }
  }

  /** The licence version the platform currently applies (public, no login). */
  async latestLicenseVersion(licenseId: string): Promise<MvoResult<MvoLicenseVersion>> {
    if (!isPlainNumber(licenseId)) return { ok: false, failure: 'blocked' }
    const result = await this.#getJson(
      `https://${MVO_DATA_HOST}/api/public/v1/licenses/${licenseId}/versions/latest`,
      null,
    )
    if (!result.ok) return result
    const parsed = latestLicenseVersionSchema.safeParse(result.value)
    if (!parsed.success) return { ok: false, failure: 'invalid_response' }
    return { ok: true, value: toLicenseVersion(parsed.data) }
  }

  /** Licence versions the account has accepted (needs the token). */
  async acceptedLicenseVersions(licenseId: string): Promise<MvoResult<string[]>> {
    if (!isPlainNumber(licenseId)) return { ok: false, failure: 'blocked' }
    const token = await this.#token()
    if (!token.ok) return token
    const result = await this.#getJson(
      `https://${MVO_DATA_HOST}/api/public/v1/licenses/${licenseId}/agreements`,
      token.value,
    )
    if (!result.ok) return result
    const parsed = agreementsSchema.safeParse(result.value)
    if (!parsed.success) return { ok: false, failure: 'invalid_response' }
    return { ok: true, value: parsed.data.map((a) => a.licenseVersion.id) }
  }

  async #getJson(url: string, token: string | null): Promise<MvoResult<unknown>> {
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (token !== null) headers.Authorization = `Bearer ${token}`
    const outcome = await safeFetchWithOutcome(
      url,
      {
        allowedHosts: [MVO_DATA_HOST],
        connectTimeoutMs: this.#config.requestTimeoutMs,
        totalTimeoutMs: this.#config.requestTimeoutMs,
        maxBytes: this.#config.maxResponseBytes,
        maxRedirects: 0,
        headers,
      },
      this.#fetchImpl,
    )
    if (!outcome.ok) return classify(outcome, 'catalog')
    const value = parseJson(outcome.result.body)
    if (value === undefined) return { ok: false, failure: 'invalid_response' }
    return { ok: true, value }
  }

  async #token(): Promise<MvoResult<string>> {
    const body = new URLSearchParams({
      grant_type: 'password',
      client_id: CLIENT_ID,
      username: this.#config.username,
      password: this.#config.password,
    }).toString()
    const outcome = await safeFetchWithOutcome(
      TOKEN_URL,
      {
        allowedHosts: [MVO_AUTH_HOST],
        connectTimeoutMs: this.#config.requestTimeoutMs,
        totalTimeoutMs: this.#config.requestTimeoutMs,
        maxBytes: this.#config.maxResponseBytes,
        maxRedirects: 0,
        maxRetries: 1,
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body,
      },
      this.#fetchImpl,
    )
    if (!outcome.ok) return classify(outcome, 'token')
    const parsed = tokenSchema.safeParse(parseJson(outcome.result.body))
    if (!parsed.success) return { ok: false, failure: 'invalid_response' }
    return { ok: true, value: parsed.data.access_token }
  }
}

/**
 * The version of `year` a data set offers now, or null. The catalog keeps
 * several years active at once (VOR listed 2021–2027 on 2026-12-20), so the
 * year is chosen by the caller, never by "the newest entry".
 */
export function versionForYear(dataSet: MvoDataSet, year: string): MvoDataSetVersion | null {
  const matches = dataSet.activeVersions.filter((v) => v.year === year)
  if (matches.length === 0) return null
  return matches.reduce((newest, v) => (v.created > newest.created ? v : newest))
}

/** True when the catalog offers a file other than the one imported last. */
export function hasNewVersion(
  dataSet: MvoDataSet,
  year: string,
  importedVersionId: string | null,
): boolean {
  const current = versionForYear(dataSet, year)
  return current !== null && current.versionId !== importedVersionId
}

function toLicenseVersion(v: z.infer<typeof licenseVersionSchema>): MvoLicenseVersion {
  return { id: v.id, name: v.name ?? null, endDate: v.endDate ?? null }
}

/**
 * The licence version this code was checked against (DBP v1.1, „Juni 2022
 * Final“, ADR-0057 L5). A new version must be read and compared before any
 * further import.
 */
export const MVO_CHECKED_LICENSE_VERSION_ID = '2'

export type MvoLicenseCheck =
  { ok: true } | { ok: false; reason: 'new_version' | 'version_ended' | 'not_accepted' }

/**
 * L5 on every run: import only while the platform still applies the licence
 * version that was checked, that version has no end date, and the account
 * has accepted it. Anything else stops the import.
 */
export function checkLicense(
  latest: MvoLicenseVersion,
  acceptedVersionIds: readonly string[],
  checkedVersionId: string = MVO_CHECKED_LICENSE_VERSION_ID,
): MvoLicenseCheck {
  if (latest.id !== checkedVersionId) return { ok: false, reason: 'new_version' }
  if (latest.endDate !== null) return { ok: false, reason: 'version_ended' }
  if (!acceptedVersionIds.includes(latest.id)) return { ok: false, reason: 'not_accepted' }
  return { ok: true }
}

/**
 * Client from the app config, or null while `MVO_USERNAME`/`MVO_PASSWORD`
 * are not both set: then the MVO import stays off (ADR-0057). Download
 * limits follow the timetable feeds (ADR-0055).
 */
export function mvoClientFromConfig(
  config: {
    MVO_USERNAME?: string | undefined
    MVO_PASSWORD?: string | undefined
    TIMETABLE_DOWNLOAD_TIMEOUT_MS: number
    TIMETABLE_MAX_DOWNLOAD_BYTES: number
  },
  fetchImpl: typeof fetch = fetch,
): MvoClient | null {
  const username = config.MVO_USERNAME?.trim() ?? ''
  const password = config.MVO_PASSWORD ?? ''
  if (username === '' || password === '') return null
  return new MvoClient(
    {
      username,
      password,
      requestTimeoutMs: 30_000,
      maxResponseBytes: 5 * 1024 * 1024,
      downloadTimeoutMs: config.TIMETABLE_DOWNLOAD_TIMEOUT_MS,
      maxDownloadBytes: config.TIMETABLE_MAX_DOWNLOAD_BYTES,
    },
    fetchImpl,
  )
}

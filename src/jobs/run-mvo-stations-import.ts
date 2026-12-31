// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { Kysely } from 'kysely'
import type { Logger } from 'pino'

import { isDeletionSafe } from '../modules/disruptions/domain/deletion-guard.js'
import { listActiveMonitorStationIds } from '../modules/monitor/monitor-repository.js'
import {
  detachMvoDataFromOtherStations,
  hideAllMvoStations,
  loadMvoVersion,
  loadRegionsByDhidPrefix,
  MVO_STATION_SOURCE,
  retireMvoStations,
  storeMvoVersion,
  writeMvoStations,
} from '../modules/monitor/mvo-station-repository.js'
import type { MvoStationWrite } from '../modules/monitor/mvo-station-repository.js'
import {
  emptyCounters,
  finishImportRun,
  pruneOldImportRuns,
  startImportRun,
} from '../modules/source-health/import-run.js'
import {
  recordSourceError,
  recordSourceStale,
  recordSourceSuccess,
} from '../modules/source-health/source-status.js'
import type { DB } from '../platform/database/types.js'
import { openGtfsArchive } from '../providers/gtfs/gtfs-zip.js'
import type { MvoClient, MvoDataSetVersion } from '../providers/mvo/mvo-client.js'
import { checkLicense, versionForYear } from '../providers/mvo/mvo-client.js'
import {
  mapMvoStationRow,
  MVO_STATIONS_DATA_SET_ID,
  MVO_STATIONS_FILE,
} from '../providers/mvo/mvo-stations.js'

/**
 * Imports the MVO station register (data set 46) into `monitor_stations`
 * (ADR-0057, Task 4c). Runs in the daily job after the Wiener Linien
 * directory, only with MVO_STATIONS_ENABLED and MVO credentials.
 *
 * - A new file is told by `dataSetVersion.id`; an unchanged one is not
 *   downloaded again.
 * - Licence rule L5: before a download the licence version must still be
 *   the checked one, without end date, and accepted by the account.
 * - Licence rule L1: once the imported version is older than
 *   MVO_MAX_VERSION_AGE_DAYS, every MVO station is hidden on every run that
 *   does not end in a successful import, and also while the import is off
 *   (`enforceMvoStationsAge`).
 * - Only rows with source `mvo` are retired, guarded like the Wiener Linien
 *   import against a truncated file.
 */

export const MVO_STATIONS_SOURCE = 'stations_mvo'
const MVO_PROVIDER_ID = 'mvo'
const BATCH_SIZE = 1000
const DAY_MS = 24 * 60 * 60 * 1000
const MIN_STATIONS = 25_000

export type MvoStationsClient = Pick<
  MvoClient,
  'listDataSets' | 'downloadFile' | 'latestLicenseVersion' | 'acceptedLicenseVersions'
>

export interface MvoStationsImportParams {
  db: Kysely<DB>
  logger: Logger
  client: MvoStationsClient
  maxVersionAgeDays: number
  importRunRetentionDays: number
  deletionGuardMaxRatio?: number
  /**
   * Fewer usable stations than this rejects the file, also on the first
   * import, where the deletion guard has nothing to compare with
   * (20.12.2026: 33.167).
   */
  minStations?: number
  now?: Date
  tmpDir?: string
}

export type MvoStationsImportOutcome = 'success' | 'unchanged' | 'stale' | 'error'

/**
 * The timetable year whose file to use: from December the coming one (the
 * year 2027 starts on 13.12.2026), falling back to the current one.
 */
export function candidateYears(now: Date): string[] {
  const year = now.getUTCFullYear()
  return now.getUTCMonth() === 11
    ? [String(year + 1), String(year)]
    : [String(year), String(year - 1)]
}

/** Rolls the import transaction back when the deletion guard trips. */
class DeletionGuardBlocked extends Error {
  constructor(readonly written: number) {
    super('deletion guard blocked')
  }
}

function isTooOld(created: Date, now: Date, maxAgeDays: number): boolean {
  return now.getTime() - created.getTime() > maxAgeDays * DAY_MS
}

/**
 * L1: hides every MVO station (and takes MVO data off Wiener Linien rows)
 * once the stored version is past its age limit. Returns the message, or
 * null while the data may still be shown.
 */
export async function enforceMvoStationsAge(params: {
  db: Kysely<DB>
  logger: Logger
  maxVersionAgeDays: number
  now?: Date
}): Promise<string | null> {
  const now = params.now ?? new Date()
  const stored = await loadMvoVersion(params.db, MVO_STATIONS_DATA_SET_ID)
  if (!stored || !isTooOld(stored.versionCreated, now, params.maxVersionAgeDays)) return null
  const hidden = await params.db.transaction().execute((trx) => hideAllMvoStations(trx))
  const message = `MVO-Haltestellen ausgeblendet: Version vom ${stored.versionCreated.toISOString().slice(0, 10)} ist älter als ${params.maxVersionAgeDays} Tage (Lizenz 6(a))`
  params.logger.warn({ source: MVO_STATIONS_SOURCE, hidden }, message)
  return message
}

export async function runMvoStationsImportJob(
  params: MvoStationsImportParams,
): Promise<MvoStationsImportOutcome> {
  const { db, logger, client } = params
  const now = params.now ?? new Date()
  const importRunId = await startImportRun(db, {
    providerId: MVO_PROVIDER_ID,
    source: MVO_STATIONS_SOURCE,
    triggeredBy: 'cli',
  })
  const counters = emptyCounters()

  /** Every run that does not import ends with the L1 check. */
  async function finish(
    outcome: MvoStationsImportOutcome,
    reason?: string,
  ): Promise<MvoStationsImportOutcome> {
    let message = reason
    if (outcome === 'stale' || outcome === 'error' || outcome === 'unchanged') {
      const aged = await enforceMvoStationsAge({
        db,
        logger,
        maxVersionAgeDays: params.maxVersionAgeDays,
        now,
      })
      if (aged) {
        if (outcome === 'unchanged') outcome = 'stale'
        message = message ? `${message}; ${aged}` : aged
      }
    }
    if (outcome === 'stale') {
      await recordSourceStale(db, MVO_STATIONS_SOURCE, MVO_PROVIDER_ID, message ?? 'stale')
    } else if (outcome === 'error') {
      await recordSourceError(db, MVO_STATIONS_SOURCE, MVO_PROVIDER_ID, message ?? 'error')
    } else {
      await recordSourceSuccess(db, MVO_STATIONS_SOURCE, MVO_PROVIDER_ID)
    }
    await finishImportRun(
      db,
      importRunId,
      outcome === 'unchanged' ? 'success' : outcome,
      counters,
      message,
    )
    try {
      await pruneOldImportRuns(db, params.importRunRetentionDays)
    } catch (err) {
      logger.warn({ err }, 'import_runs retention cleanup failed (non-fatal)')
    }
    return outcome
  }

  /** L5: null when the download may go ahead, otherwise the reason. */
  async function licenceAllowsDownload(licenseId: string | null): Promise<string | null> {
    if (licenseId === null) return 'Datensatz 46 nennt keine Lizenz'
    const latest = await client.latestLicenseVersion(licenseId)
    if (!latest.ok) return `Lizenz nicht abrufbar (${latest.failure})`
    const accepted = await client.acceptedLicenseVersions(licenseId)
    if (!accepted.ok) return `Angenommene Lizenzversionen nicht abrufbar (${accepted.failure})`
    const check = checkLicense(latest.value, accepted.value)
    return check.ok ? null : `Lizenz von Datensatz 46 erlaubt keinen Import (${check.reason})`
  }

  let workDir: string | null = null
  try {
    const catalog = await client.listDataSets()
    if (!catalog.ok) {
      return await finish('stale', `MVO-Katalog nicht abrufbar (${catalog.failure})`)
    }
    const dataSet = catalog.value.find((set) => set.id === MVO_STATIONS_DATA_SET_ID)
    let version: MvoDataSetVersion | null = null
    for (const year of candidateYears(now)) {
      version = dataSet ? versionForYear(dataSet, year) : null
      if (version) break
    }
    if (!version) {
      return await finish('stale', 'Datensatz 46 hat keine Version für das laufende Fahrplanjahr')
    }

    const versionCreated = new Date(version.created)
    if (
      Number.isNaN(versionCreated.getTime()) ||
      isTooOld(versionCreated, now, params.maxVersionAgeDays)
    ) {
      return await finish(
        'stale',
        `Neueste Version von Datensatz 46 ist zu alt (${version.created})`,
      )
    }

    // L5 on every run, also when the file is unchanged: a changed, ended or
    // no longer accepted licence shows as stale, and L1 then ends the use
    // of the data once its age limit is reached.
    const licence = await licenceAllowsDownload(dataSet?.licenseId ?? null)
    if (licence) return await finish('stale', licence)

    const stored = await loadMvoVersion(db, MVO_STATIONS_DATA_SET_ID)
    if (stored?.versionId === version.versionId) {
      logger.info({ source: MVO_STATIONS_SOURCE, version: version.versionId }, 'unchanged')
      return await finish('unchanged')
    }

    workDir = await mkdtemp(path.join(params.tmpDir ?? tmpdir(), 'mvo-46-'))
    const zipPath = path.join(workDir, 'haltestellen.zip')
    const download = await client.downloadFile(MVO_STATIONS_DATA_SET_ID, version.year, zipPath)
    if (!download.ok) {
      return await finish('stale', `Download von Datensatz 46 fehlgeschlagen (${download.failure})`)
    }

    const regions = await loadRegionsByDhidPrefix(db)
    const archive = await openGtfsArchive(zipPath)
    const skipped: Record<string, number> = {}
    let result: { written: number; retired: number; guardBlocked: boolean }
    try {
      if (!archive.has(MVO_STATIONS_FILE)) {
        return await finish('error', `${MVO_STATIONS_FILE} fehlt im Archiv von Datensatz 46`)
      }
      result = await db
        .transaction()
        .execute(async (trx) => {
          const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Vienna' }).format(now)
          const activeBefore = await listActiveMonitorStationIds(trx, MVO_STATION_SOURCE)
          const touched = new Set<number>()
          const seenDhids = new Set<string>()
          let batch: MvoStationWrite[] = []
          for await (const row of archive.rows(MVO_STATIONS_FILE)) {
            counters.recordsRead += 1
            const mapped = mapMvoStationRow(row, today)
            const region = mapped.ok ? regions.get(mapped.station.dhidPrefix) : undefined
            if (!mapped.ok || region === undefined) {
              const reason = mapped.ok ? 'unknown_region' : mapped.skip
              skipped[reason] = (skipped[reason] ?? 0) + 1
              continue
            }
            if (touched.has(mapped.station.diva) || seenDhids.has(mapped.station.dhid)) {
              skipped.duplicate = (skipped.duplicate ?? 0) + 1
              continue
            }
            touched.add(mapped.station.diva)
            seenDhids.add(mapped.station.dhid)
            batch.push({ ...mapped.station, region })
            if (batch.length >= BATCH_SIZE) {
              await writeMvoStations(trx, batch)
              batch = []
            }
          }
          await writeMvoStations(trx, batch)

          const missing = [...activeBefore].filter((id) => !touched.has(id))
          const guard = { maxDeletedRatio: params.deletionGuardMaxRatio }
          // Compared with the visible rows and with the last imported file:
          // after L1 has hidden every row, only the latter is left.
          const lastCount = stored?.stationCount ?? 0
          const safe =
            touched.size >= (params.minStations ?? MIN_STATIONS) &&
            isDeletionSafe(activeBefore.size, missing.length, guard) &&
            isDeletionSafe(lastCount, Math.max(0, lastCount - touched.size), guard)
          // A truncated file must not leave a mix of old and new rows.
          if (!safe) throw new DeletionGuardBlocked(touched.size)
          await retireMvoStations(trx, missing)
          await detachMvoDataFromOtherStations(trx, [...touched])
          await storeMvoVersion(trx, MVO_STATIONS_DATA_SET_ID, {
            year: version.year,
            versionId: version.versionId,
            versionCreated,
            stationCount: touched.size,
          })
          return { written: touched.size, retired: missing.length, guardBlocked: false }
        })
        .catch((err: unknown) => {
          if (err instanceof DeletionGuardBlocked) {
            return { written: err.written, retired: 0, guardBlocked: true }
          }
          throw err
        })
    } finally {
      archive.close()
    }

    counters.recordsCreated = result.guardBlocked ? 0 : result.written
    counters.recordsSkipped = Object.values(skipped).reduce((sum, n) => sum + n, 0)
    logger.info({ source: MVO_STATIONS_SOURCE, ...result, skipped }, 'mvo stations import')
    if (result.guardBlocked) {
      return await finish(
        'stale',
        'Massenloeschung uebersprungen: zu viele MVO-Haltestellen fehlten im neuen Datensatz oder er war zu klein, Import verworfen',
      )
    }
    return await finish('success')
  } catch (err) {
    counters.technicalErrors += 1
    const message = err instanceof Error ? err.message : 'unknown error'
    logger.error({ err, source: MVO_STATIONS_SOURCE }, 'mvo stations import failed')
    await finish('error', message).catch(() => undefined)
    return 'error'
  } finally {
    if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

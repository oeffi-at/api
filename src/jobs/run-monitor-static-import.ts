// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'
import type { Logger } from 'pino'

import { isDeletionSafe } from '../modules/disruptions/domain/deletion-guard.js'
import {
  listActiveMonitorPlatformIds,
  listActiveMonitorStationIds,
  WIENER_LINIEN_STATION_SOURCE,
  listManuallyHiddenMonitorStationDivas,
  loadAllMonitorRouteRows,
  markMonitorPlatformsDeleted,
  markMonitorStationsDeleted,
  upsertMonitorPlatform,
  upsertMonitorStation,
} from '../modules/monitor/monitor-repository.js'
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
import {
  diffPrimaries,
  formatDriftMessage,
  isDriftSuspicious,
  summarizePrimaries,
} from '../modules/monitor/domain/line-route-drift.js'
import type { PrimaryDrift } from '../modules/monitor/domain/line-route-drift.js'
import type { WienerLinienMonitorStaticProvider } from '../providers/wiener-linien/monitor-static-client.js'
import { toWlLineId } from '../providers/wiener-linien/monitor-static-mapping.js'
import type { DB } from '../platform/database/types.js'

/**
 * Orchestration for the Abfahrtsmonitor stop-directory import — same
 * fetch/validate/persist-in-a-transaction/ImportRun-bookkeeping shape as
 * jobs/run-static-data-import.ts (Phase 5, module 3), reusing the same
 * `isDeletionSafe` guard. Station and platform retirement share one guard
 * decision (both come from the same five-CSV fetch being complete or
 * not) rather than two independent ones — proportionate for a directory
 * this size, see docs/adr/0013-monitor-stop-identity.md and
 * docs/adr/0033-wl-ogd-source-migration.md.
 */

const MONITOR_STATIC_SOURCE = 'monitor_static'

export interface MonitorStaticImportJobParams {
  db: Kysely<DB>
  logger: Logger
  provider: WienerLinienMonitorStaticProvider
  importRunRetentionDays: number
  /**
   * Escape hatch for the one-time ADR-0033 identity cutover: the first run against a database still populated
   * from the old `data.wien.gv.at`-sourced ids sees nearly every existing
   * `monitor_stations`/`monitor_platforms` row as "missing" (old
   * `HALTESTELLEN_ID`/`STEIG_ID` values vs. the new DIVA/identity ids),
   * which trips the deletion guard every single run, forever — this is an
   * intentional one-time id replacement, not an incomplete feed. Same
   * mechanism as disruptions-repository.ts's `ImportBatchParams.deletionGuardMaxRatio`
   * and run-static-data-import.ts's `StaticDataImportJobParams.deletionGuardMaxRatio`
   * — set to `1` for a single manual run right after deploying this
   * migration, then unset again immediately. See
   * env.ts's `MONITOR_STATIC_DELETION_GUARD_MAX_RATIO`.
   */
  deletionGuardMaxRatio?: number
}

export type MonitorStaticImportOutcome = 'success' | 'stale' | 'error'

async function pruneQuietly(db: Kysely<DB>, retentionDays: number, logger: Logger): Promise<void> {
  try {
    await pruneOldImportRuns(db, retentionDays)
  } catch (err) {
    logger.warn({ err }, 'import_runs retention cleanup failed (non-fatal)')
  }
}

export async function runMonitorStaticImportJob(
  params: MonitorStaticImportJobParams,
): Promise<MonitorStaticImportOutcome> {
  const { db, logger, provider } = params
  const importRunId = await startImportRun(db, {
    providerId: provider.providerId,
    source: MONITOR_STATIC_SOURCE,
    triggeredBy: 'cli',
  })
  const counters = emptyCounters()

  try {
    const batch = await provider.fetchMonitorStaticData()
    if (batch === null) {
      const message = 'Abfahrtsmonitor-Haltestellenverzeichnis konnte nicht geladen werden'
      logger.warn({ source: MONITOR_STATIC_SOURCE }, message)
      await recordSourceStale(db, MONITOR_STATIC_SOURCE, provider.providerId, message)
      await finishImportRun(db, importRunId, 'stale', counters, message)
      await pruneQuietly(db, params.importRunRetentionDays, logger)
      return 'stale'
    }

    counters.recordsRead = batch.stations.length + batch.platforms.length

    const result = await db.transaction().execute(async (trx) => {
      // ADR-0038 drift check: the visible routes before this import.
      const routesBefore = await loadAllMonitorRouteRows(trx)
      const activeStationsBefore = await listActiveMonitorStationIds(
        trx,
        WIENER_LINIEN_STATION_SOURCE,
      )
      const activePlatformsBefore = await listActiveMonitorPlatformIds(trx)
      const manuallyHiddenDivas = await listManuallyHiddenMonitorStationDivas(trx)

      for (const station of batch.stations) {
        await upsertMonitorStation(trx, {
          id: station.diva,
          diva: station.diva,
          name: station.name,
          municipality: station.municipality,
          lat: station.lat,
          lon: station.lon,
        })
        if (manuallyHiddenDivas.has(station.diva)) {
          await trx
            .updateTable('monitor_stations')
            .set({ manually_hidden: true })
            .where('id', '=', station.diva)
            .execute()
        }
      }
      const touchedPlatformIds = new Set<number>()
      for (const platform of batch.platforms) {
        const id = await upsertMonitorPlatform(trx, {
          stationId: platform.diva,
          rbl: platform.rbl,
          lineName: platform.lineName,
          direction: platform.direction,
          sortOrder: platform.sortOrder,
          platformLabel: platform.platformLabel,
          wlLineId: toWlLineId(platform.lineId),
          patternId: platform.patternId,
          lat: platform.lat,
          lon: platform.lon,
        })
        touchedPlatformIds.add(id)
      }

      const touchedStationIds = new Set(batch.stations.map((s) => s.diva))
      const missingStationIds = [...activeStationsBefore].filter((id) => !touchedStationIds.has(id))
      const missingPlatformIds = [...activePlatformsBefore].filter(
        (id) => !touchedPlatformIds.has(id),
      )

      const deletionSafe =
        isDeletionSafe(activeStationsBefore.size, missingStationIds.length, {
          maxDeletedRatio: params.deletionGuardMaxRatio,
        }) &&
        isDeletionSafe(activePlatformsBefore.size, missingPlatformIds.length, {
          maxDeletedRatio: params.deletionGuardMaxRatio,
        })

      if (deletionSafe) {
        await markMonitorStationsDeleted(trx, missingStationIds)
        await markMonitorPlatformsDeleted(trx, missingPlatformIds)
      }

      // Diagnostics only — a failure here must never fail the import itself.
      let routeDrift: PrimaryDrift | null = null
      if (routesBefore.size > 0) {
        try {
          routeDrift = diffPrimaries(
            summarizePrimaries(routesBefore),
            summarizePrimaries(await loadAllMonitorRouteRows(trx)),
          )
        } catch (err) {
          logger.warn({ err, source: MONITOR_STATIC_SOURCE }, 'line-route drift check failed')
        }
      }

      return {
        routeDrift,
        stationsWritten: batch.stations.length,
        platformsWritten: batch.platforms.length,
        stationsTerminated: missingStationIds.length,
        platformsTerminated: missingPlatformIds.length,
        deletionGuardBlocked: !deletionSafe,
      }
    })

    counters.recordsCreated = result.stationsWritten + result.platformsWritten
    counters.recordsSkipped = result.stationsTerminated + result.platformsTerminated

    if (result.deletionGuardBlocked) {
      const message =
        'Massenloeschung uebersprungen: zu viele Haltestellen/Steige fehlten im neuen Datensatz, wirkt wie ein unvollstaendiger Feed.'
      logger.warn(
        { source: MONITOR_STATIC_SOURCE, message },
        'deletion guard blocked mass termination',
      )
      await recordSourceStale(db, MONITOR_STATIC_SOURCE, provider.providerId, message)
      await finishImportRun(db, importRunId, 'stale', counters, message)
      await pruneQuietly(db, params.importRunRetentionDays, logger)
      return 'stale'
    }

    // ADR-0038: a suspicious change of the primary routes is surfaced in the
    // import report (import_runs.message), never corrected automatically.
    const { routeDrift, ...summary } = result
    const driftMessage =
      routeDrift !== null && isDriftSuspicious(routeDrift)
        ? formatDriftMessage(routeDrift)
        : undefined
    if (routeDrift !== null) {
      const { examples, addedLines, removedLines, ...counts } = routeDrift
      logger.info({ source: MONITOR_STATIC_SOURCE, ...counts }, 'line-route primary drift')
      if (driftMessage !== undefined) {
        logger.warn(
          { source: MONITOR_STATIC_SOURCE, ...counts, addedLines, removedLines, examples },
          'line-route primaries changed unusually much',
        )
      }
    }

    await recordSourceSuccess(db, MONITOR_STATIC_SOURCE, provider.providerId)
    await finishImportRun(db, importRunId, 'success', counters, driftMessage)
    await pruneQuietly(db, params.importRunRetentionDays, logger)
    logger.info({ source: MONITOR_STATIC_SOURCE, ...summary }, 'monitor static import completed')
    return 'success'
  } catch (err) {
    counters.technicalErrors += 1
    const message = err instanceof Error ? err.message : 'unknown error'
    logger.error({ err, source: MONITOR_STATIC_SOURCE }, 'monitor static import failed')
    await recordSourceError(db, MONITOR_STATIC_SOURCE, provider.providerId, message).catch(
      () => undefined,
    )
    await finishImportRun(db, importRunId, 'error', counters, message).catch(() => undefined)
    await pruneQuietly(db, params.importRunRetentionDays, logger)
    return 'error'
  }
}

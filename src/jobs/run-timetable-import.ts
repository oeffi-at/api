// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { Kysely } from 'kysely'
import type { Logger } from 'pino'

import { decideActivation, expiryState } from '../modules/timetable/domain/activation.js'
import { candidateFeedUrls } from '../modules/timetable/domain/feed-url.js'
import type { TimetableFeedProfile } from '../modules/timetable/domain/feed-profiles.js'
import { divaForStop, linkStops, parseDhid } from '../modules/timetable/domain/stop-links.js'
import type { StopLinkResult } from '../modules/timetable/domain/stop-links.js'
import {
  activateFeedVersion,
  insertFeedVersion,
  loadFeedState,
  loadLinkTargets,
  loadStopLinkInputs,
  markFeedChecked,
  replaceStopLinks,
} from '../modules/timetable/timetable-repository.js'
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
import type {
  SafeDownloadConditions,
  SafeDownloadOutcome,
} from '../platform/http/safe-http-client.js'
import { readGtfsFeed } from '../providers/gtfs/gtfs-feed.js'
import { addDays } from '../providers/gtfs/gtfs-time.js'
import { openGtfsArchive } from '../providers/gtfs/gtfs-zip.js'
import { calendarCoverage } from '../providers/gtfs/service-calendar.js'

/**
 * Orchestration of one timetable feed import (ADR-0055): download (only if
 * changed), read, decide, write a new version, link its stops to the
 * Abfahrtsmonitor directory, activate it and drop the old one — the last
 * three in one transaction, so the API never sees a half-written timetable.
 * An unchanged feed is not read again, but its stop links are refreshed,
 * because the directory import that runs before it may have changed.
 */

export function timetableSource(profile: TimetableFeedProfile): string {
  return `timetable_${profile.key.replace(/-/g, '_')}`
}

export interface TimetableImportJobParams {
  db: Kysely<DB>
  logger: Logger
  profile: TimetableFeedProfile
  /** URL or `{year}` template (feed-url.ts). */
  urlTemplate: string
  /** Vienna calendar date of the run, `YYYY-MM-DD`. */
  today: string
  download: (
    url: string,
    filePath: string,
    conditions: SafeDownloadConditions | undefined,
  ) => Promise<SafeDownloadOutcome>
  minTripRatio: number
  expiryWarningDays: number
  importRunRetentionDays: number
  tmpDir?: string
}

export type TimetableImportOutcome = 'activated' | 'unchanged' | 'skipped' | 'stale' | 'error'

/** Share of malformed trips above which a feed counts as broken. */
const MAX_INVALID_RATIO = 0.01

function linkSummary(result: StopLinkResult): string {
  const reasons = new Map<string, number>()
  for (const { reason } of result.unlinked) reasons.set(reason, (reasons.get(reason) ?? 0) + 1)
  const parts = [...reasons].map(([reason, n]) => `${reason} ${n}`)
  return `${result.links.length} verknüpft${parts.length ? `, ohne Haltestelle: ${parts.join(', ')}` : ''}`
}

/** Links the stops of one feed version to the Abfahrtsmonitor directory (inside the caller's transaction). */
async function linkVersionStops(
  trx: Kysely<DB>,
  profile: TimetableFeedProfile,
  versionId: number,
): Promise<StopLinkResult> {
  const targets = await loadLinkTargets(trx)
  const stops = await loadStopLinkInputs(trx, versionId, profile)
  const result = linkStops(stops, targets.stations, targets.platforms, {
    linkPlatforms: profile.linkPlatforms,
  })
  await replaceStopLinks(trx, versionId, result.links)
  return result
}

async function relinkVersion(
  db: Kysely<DB>,
  profile: TimetableFeedProfile,
  versionId: number,
): Promise<StopLinkResult> {
  return db.transaction().execute((trx) => linkVersionStops(trx, profile, versionId))
}

export async function runTimetableImportJob(
  params: TimetableImportJobParams,
): Promise<TimetableImportOutcome> {
  const { db, logger, profile } = params
  const source = timetableSource(profile)
  const importRunId = await startImportRun(db, {
    providerId: profile.providerId,
    source,
    triggeredBy: 'cli',
  })
  const counters = emptyCounters()
  const filePath = path.join(
    params.tmpDir ?? tmpdir(),
    `oeffi-timetable-${profile.key}-${process.pid}.zip`,
  )

  const finish = async (
    outcome: TimetableImportOutcome,
    message: string | null,
  ): Promise<TimetableImportOutcome> => {
    // Source status reflects the timetable as served, not only this run.
    const state = await loadFeedState(db, profile.key)
    const expiry = expiryState(
      state.activeVersionId === null ? null : state,
      params.today,
      addDays(params.today, params.expiryWarningDays),
    )
    const label = profile.label
    if (outcome === 'error') {
      await recordSourceError(db, source, profile.providerId, message ?? 'Fehler')
    } else if (expiry.state === 'expired') {
      await recordSourceStale(
        db,
        source,
        profile.providerId,
        `Fahrplan ${label} ist am ${expiry.validTo} abgelaufen, neuer Fahrplan noch nicht verfügbar`,
      )
    } else if (expiry.state === 'ending') {
      await recordSourceStale(
        db,
        source,
        profile.providerId,
        `Fahrplan ${label} endet am ${expiry.validTo}, Nachfolger noch nicht verfügbar`,
      )
    } else if (expiry.state === 'none') {
      await recordSourceStale(db, source, profile.providerId, message ?? 'Kein Fahrplan geladen')
    } else if (outcome === 'stale') {
      await recordSourceStale(
        db,
        source,
        profile.providerId,
        message ?? 'Fahrplan nicht aktualisiert',
      )
    } else {
      await recordSourceSuccess(db, source, profile.providerId, message)
    }
    const runStatus = outcome === 'error' ? 'error' : outcome === 'stale' ? 'stale' : 'success'
    await finishImportRun(db, importRunId, runStatus, counters, message)
    try {
      await pruneOldImportRuns(db, params.importRunRetentionDays)
    } catch (err) {
      logger.warn({ err }, 'import_runs retention cleanup failed (non-fatal)')
    }
    logger.info({ source, outcome, message, expiry }, 'timetable import finished')
    return outcome
  }

  try {
    await markFeedChecked(db, profile.key, profile.providerId)
    const state = await loadFeedState(db, profile.key)
    const candidates = candidateFeedUrls(params.urlTemplate, params.today)
    let lastSkip: string | null = null

    for (const url of candidates) {
      const conditions =
        state.activeVersionId !== null && url === state.sourceUrl
          ? { etag: state.etag, lastModified: state.lastModified }
          : undefined
      const download = await params.download(url, filePath, conditions)
      if (!download.ok) {
        if (download.reason === 'http_status' && download.status === 404 && candidates.length > 1) {
          logger.info({ source, url }, 'timetable feed not published (404), trying next')
          continue
        }
        const detail = download.status ? `HTTP ${download.status}` : download.reason
        return await finish('stale', `Download fehlgeschlagen (${detail}): ${url}`)
      }

      if (download.notModified) {
        // A server may answer 304 without our conditions; without a stored version that is no feed at all.
        if (state.activeVersionId === null) {
          return await finish('stale', `Download lieferte 304 ohne gespeicherte Version: ${url}`)
        }
        const result = await relinkVersion(db, profile, state.activeVersionId)
        counters.recordsUnchanged = state.tripCount ?? 0
        return await finish('unchanged', `unverändert; Haltestellen: ${linkSummary(result)}`)
      }

      // ÖBB: only trips that stop in Vienna or at another Abfahrtsmonitor
      // station (Badner Bahn), with their whole run for destination and „via“.
      let keepTrip: ((stopIds: readonly string[]) => boolean) | undefined
      if (profile.onlyRelevantStations) {
        const { stations } = await loadLinkTargets(db)
        const divas = new Set(stations.map((s) => s.diva))
        const relevant = (stopId: string) => {
          if (parseDhid(stopId)?.region === '49') return true
          const diva = divaForStop(stopId)
          return diva !== null && divas.has(diva)
        }
        keepTrip = (stopIds) => stopIds.some(relevant)
      }

      const archive = await openGtfsArchive(filePath)
      let feed
      try {
        feed = await readGtfsFeed(archive, { keepTrip })
      } finally {
        archive.close()
      }
      counters.recordsRead = feed.stats.tripsRead
      counters.validationErrors = feed.stats.invalid

      if (feed.stats.invalid > feed.stats.tripsRead * MAX_INVALID_RATIO) {
        return await finish(
          'stale',
          `Feed verworfen: ${feed.stats.invalid} fehlerhafte Einträge bei ${feed.stats.tripsRead} Fahrten (${url})`,
        )
      }

      const coverage = calendarCoverage(feed.services, feed.serviceExceptions)
      const decision = decideActivation({
        today: params.today,
        active:
          state.activeVersionId === null
            ? null
            : {
                validFrom: state.validFrom,
                validTo: state.validTo,
                tripCount: state.tripCount ?? 0,
              },
        candidate: {
          validFrom: coverage?.validFrom ?? null,
          validTo: coverage?.validTo ?? null,
          tripCount: feed.trips.length,
        },
        minTripRatio: params.minTripRatio,
      })

      if (decision.action === 'skip') {
        lastSkip = `Feed ${url} nicht übernommen (${decision.reason}; gültig ${coverage?.validFrom ?? '?'} bis ${coverage?.validTo ?? '?'}, ${feed.trips.length} Fahrten)`
        logger.info({ source, url, reason: decision.reason }, 'timetable feed skipped')
        if (decision.reason === 'future') continue
        break
      }

      const linkResult = await db.transaction().execute(async (trx) => {
        const versionId = await insertFeedVersion(
          trx,
          {
            feedKey: profile.key,
            sourceUrl: url,
            etag: download.etag,
            lastModified: download.lastModified,
            validFrom: coverage?.validFrom ?? null,
            validTo: coverage?.validTo ?? null,
          },
          feed,
        )
        const result = await linkVersionStops(trx, profile, versionId)
        await activateFeedVersion(trx, profile, versionId)
        return result
      })
      counters.recordsCreated = feed.trips.length
      return await finish(
        'activated',
        `neu: ${url}, gültig ${coverage?.validFrom} bis ${coverage?.validTo}, ${feed.trips.length} Fahrten, ${feed.patterns.length} Muster; Haltestellen: ${linkSummary(linkResult)}`,
      )
    }

    if (state.activeVersionId !== null) {
      await relinkVersion(db, profile, state.activeVersionId)
    }
    return await finish(lastSkip ? 'skipped' : 'stale', lastSkip ?? 'Kein Fahrplan-Feed gefunden')
  } catch (err) {
    counters.technicalErrors += 1
    const message = err instanceof Error ? err.message : 'unknown error'
    logger.error({ err, source }, 'timetable import failed')
    return finish('error', message).catch(() => 'error' as const)
  } finally {
    await rm(filePath, { force: true }).catch(() => undefined)
  }
}

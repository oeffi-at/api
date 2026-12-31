// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import type { Kysely } from 'kysely'
import type { Logger } from 'pino'

import { isDeletionSafe } from '../modules/disruptions/domain/deletion-guard.js'
import {
  listModes,
  upsertLineByName,
  upsertLineGeometry,
} from '../modules/lines/lines-repository.js'
import { classifyLineMode } from '../modules/lines/mode-classifier.js'
import { computeMapRevision } from '../modules/map/map-revision.js'
import { findOperatorBySlug } from '../modules/operators/operators-repository.js'
import type { StaticTransitDataProvider } from '../modules/shared/static-transit-data-provider.js'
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
import { planStopReconciliation } from '../modules/stops/stop-reconciliation.js'
import {
  listActiveStopsSnapshot,
  markStopsDeleted,
  replaceStopLines,
  updateStopIdentity,
  upsertStop,
  vacateStopExternalIds,
} from '../modules/stops/stops-repository.js'
import type { DB } from '../platform/database/types.js'

/**
 * Orchestration for the static Wiener-Linien network import (stops + line
 * geometry, Phase 5 module 3 — docs/adr/0011-static-data-scope-and-map-endpoint.md).
 * Same overall shape as jobs/run-wiener-linien-import.ts (fetch ->
 * validate -> persist, wrapped in ImportRun/SourceStatus bookkeeping,
 * fail-safe throughout), but a single combined batch rather than a
 * per-source loop — both WFS feeds must succeed together (see
 * modules/shared/static-transit-data-provider.ts's fail-closed contract).
 *
 * Only stops are deletion-guarded/retired by this import (`stops.deleted`).
 * Lines are shared with the real-time disruption pipeline (a line can be
 * auto-vivified by a live feed with no static geometry yet, or vice
 * versa) — this import only ever creates/updates a line's mode/geometry,
 * never marks one deleted; see the ADR's "Alternativen" section for why
 * line retirement is out of scope here.
 *
 * Stop identity (incident, 2026-09-01): ADR-0011 documented
 * `OEFFHALTESTOGD`'s `OBJECTID` as a stable natural key, but a live
 * re-fetch proved that wrong — the same physical stop ("Mauerbach
 * Bieglerweg", identical coordinates) came back under a different
 * `OBJECTID`, consistent with the whole dataset being renumbered on an
 * upstream reload. Matching by `external_id` alone makes every existing
 * stop look "missing" and every incoming one look "new", which trips the
 * deletion guard (correctly — see deletion-guard.ts) and, since a blocked
 * run back then still committed its upserts, kept inserting a duplicate
 * `stops` row per renumbered stop on every attempt. The guard now decides
 * before the snapshot writes anything (see StaticDataGuardBlocked below).
 *
 * Matching therefore runs as a whole-batch plan against one immutable
 * pre-import snapshot (modules/stops/stop-reconciliation.ts holds the
 * rules and their rationale) rather than a decision per incoming stop, and
 * the writes below carry that plan out, once the deletion guard has
 * accepted it, in three ordered steps — free the `external_id`s that
 * change hands, update the matched rows by internal id, then insert what
 * is genuinely new. The ordering is what keeps a
 * renumbering that permutes or reuses ids from violating
 * `stops.external_id`'s UNIQUE constraint mid-transaction.
 */

const STATIC_DATA_SOURCE = 'static_data'

type GuardDiagnostics = {
  reconciliation: ReturnType<typeof planStopReconciliation>['stats']
  samples: {
    missing: Array<{ id: number; externalId: string; name: string }>
    new: Array<{ externalId: string; name: string }>
  }
}

/**
 * Aborts the snapshot's transaction before its first write while carrying
 * the guard diagnostics out of it — the transaction has only read at that
 * point, so there is nothing to roll back.
 */
class StaticDataGuardBlocked extends Error {
  constructor(readonly diagnostics: GuardDiagnostics) {
    super('static data deletion guard blocked the snapshot')
  }
}

/** Examples logged per category on a guard block — never full id lists. */
const DIAGNOSTIC_SAMPLE_SIZE = 5
const OPERATOR_SLUG = 'wiener-linien'

export interface StaticDataImportJobParams {
  db: Kysely<DB>
  logger: Logger
  provider: StaticTransitDataProvider
  importRunRetentionDays: number
  /**
   * Escape hatch for a deliberate, one-time reconciliation run — same
   * mechanism as disruptions-repository.ts's ImportBatchParams.deletionGuardMaxRatio.
   * Left undefined in every normal run, so the guard's built-in 50%
   * threshold always applies unless explicitly overridden — see env.ts's
   * STATIC_DATA_DELETION_GUARD_MAX_RATIO for how this gets set.
   */
  deletionGuardMaxRatio?: number
}

export type StaticDataImportOutcome = 'success' | 'stale' | 'error'

async function pruneQuietly(db: Kysely<DB>, retentionDays: number, logger: Logger): Promise<void> {
  try {
    await pruneOldImportRuns(db, retentionDays)
  } catch (err) {
    logger.warn({ err }, 'import_runs retention cleanup failed (non-fatal)')
  }
}

export async function runStaticDataImportJob(
  params: StaticDataImportJobParams,
): Promise<StaticDataImportOutcome> {
  const { db, logger, provider } = params
  const importRunId = await startImportRun(db, {
    providerId: provider.providerId,
    source: STATIC_DATA_SOURCE,
    triggeredBy: 'cli',
  })
  const counters = emptyCounters()

  try {
    const operator = await findOperatorBySlug(db, OPERATOR_SLUG)
    if (!operator) {
      throw new Error(`Operator not seeded: ${OPERATOR_SLUG}`)
    }
    const operatorId = operator.id

    const batch = await provider.fetchStaticData()
    if (batch === null) {
      const message = 'Statische Netzdaten konnten nicht geladen werden'
      logger.warn({ source: STATIC_DATA_SOURCE }, message)
      await recordSourceStale(db, STATIC_DATA_SOURCE, provider.providerId, message)
      await finishImportRun(db, importRunId, 'stale', counters, message)
      await pruneQuietly(db, params.importRunRetentionDays, logger)
      return 'stale'
    }

    counters.recordsRead = batch.stops.length + batch.lineGeometries.length

    let result: { created: number; updated: number; terminated: number }
    try {
      result = await db.transaction().execute(async (trx) => {
        // --- decide first: snapshot, plan and guard are read-only/pure.
        // Nothing below may write before the guard has accepted the plan —
        // a blocked run must leave stops, stop_lines, lines, their geometry
        // and map_state exactly as they were (ADR-0011 Nachtrag), and it
        // should cost a read plus the reconciliation, not a write-then-
        // rollback of the whole feed. Same snapshot-before-writes pattern as
        // disruptions-repository.ts's deletion guard. ---
        const activeBefore = await listActiveStopsSnapshot(trx)
        const plan = planStopReconciliation(activeBefore, batch.stops)

        if (plan.duplicateExternalIds.length > 0) {
          logger.warn(
            { source: STATIC_DATA_SOURCE, externalIds: plan.duplicateExternalIds.slice(0, 20) },
            'static data feed lists the same stop external_id more than once; keeping the first',
          )
        }

        const missingIds = plan.missingRowIds

        if (
          !isDeletionSafe(activeBefore.length, missingIds.length, {
            maxDeletedRatio: params.deletionGuardMaxRatio,
          })
        ) {
          // A handful of examples, never the full lists (there can be
          // thousands) — enough to tell a reissued id from a renamed or
          // genuinely vanished stop in the next incident.
          const snapshotById = new Map(activeBefore.map((row) => [row.id, row]))
          throw new StaticDataGuardBlocked({
            reconciliation: plan.stats,
            samples: {
              missing: missingIds.slice(0, DIAGNOSTIC_SAMPLE_SIZE).flatMap((id) => {
                const row = snapshotById.get(id)
                return row ? [{ id: row.id, externalId: row.externalId, name: row.name }] : []
              }),
              new: plan.entries
                .filter((entry) => entry.match === 'new')
                .slice(0, DIAGNOSTIC_SAMPLE_SIZE)
                .map((entry) => ({
                  externalId: entry.incoming.externalId,
                  name: entry.incoming.name,
                })),
            },
          })
        }

        // --- accepted: only from here on is anything written ---
        const modes = await listModes(trx)

        // --- lines: group geometry paths by name, upsert + set geometry ---
        const pathsByLineName = new Map<string, [number, number][][]>()
        for (const entry of batch.lineGeometries) {
          const paths = pathsByLineName.get(entry.lineName) ?? []
          paths.push(entry.path)
          pathsByLineName.set(entry.lineName, paths)
        }
        const lineIdByName = new Map<string, number>()
        for (const [lineName, paths] of pathsByLineName) {
          const modeId = classifyLineMode(lineName, modes)
          const lineId = await upsertLineByName(trx, operatorId, lineName, modeId)
          await upsertLineGeometry(trx, lineId, paths)
          lineIdByName.set(lineName, lineId)
        }

        async function resolveLineId(lineName: string): Promise<number> {
          const existing = lineIdByName.get(lineName)
          if (existing !== undefined) {
            return existing
          }
          const modeId = classifyLineMode(lineName, modes)
          const lineId = await upsertLineByName(trx, operatorId, lineName, modeId)
          lineIdByName.set(lineName, lineId)
          return lineId
        }

        // --- stops ---
        // Step 1 — free every external_id that changes hands, so a permuted
        // or reused OBJECTID cannot violate the UNIQUE constraint below.
        await vacateStopExternalIds(trx, plan.vacateExternalIds)

        let created = 0
        let updated = 0

        for (const entry of plan.entries) {
          const stop = entry.incoming
          const stopInput = {
            externalId: stop.externalId,
            name: stop.name,
            shortName: stop.shortName,
            lat: stop.lat,
            lon: stop.lon,
          }

          let stopId: number
          if (entry.rowId !== null) {
            // Step 2 — matched rows are addressed by internal id.
            await updateStopIdentity(trx, entry.rowId, stopInput)
            stopId = entry.rowId
            updated += 1
          } else {
            // Step 3 — genuinely new. Still an upsert: a soft-deleted row
            // (absent from the snapshot) may hold this external_id, and
            // resurrecting it is the intended behaviour.
            stopId = await upsertStop(trx, stopInput)
            created += 1
          }

          const lineIds: number[] = []
          for (const lineName of stop.lineNames) {
            lineIds.push(await resolveLineId(lineName))
          }
          await replaceStopLines(trx, stopId, lineIds)
        }

        await markStopsDeleted(trx, missingIds)

        // Only a fully applied snapshot advances the map revision.
        const revision = computeMapRevision(batch.stops, batch.lineGeometries)
        const now = new Date()
        await trx
          .insertInto('map_state')
          .values({ id: true, revision, updated_at: now })
          .onConflict((oc) => oc.column('id').doUpdateSet({ revision, updated_at: now }))
          .execute()

        return { created, updated, terminated: missingIds.length }
      })
    } catch (err) {
      if (!(err instanceof StaticDataGuardBlocked)) {
        throw err
      }
      // Nothing was written, so recordsCreated/Changed/Skipped stay 0.
      const { reconciliation: stats, samples } = err.diagnostics
      const ratioPercent =
        stats.activeBefore > 0 ? Math.round((stats.missing / stats.activeBefore) * 100) : 0
      const message =
        `Massenloeschung uebersprungen: ${stats.missing} von ${stats.activeBefore} aktiven Haltestellen (${ratioPercent}%) ` +
        `fehlten im neuen Datensatz (eingehend: ${stats.incoming}, neu: ${stats.new}), wirkt wie ein unvollstaendiger Feed.`
      // Structured so the next incident shows whether the WFS really
      // shrank, OBJECTIDs were reissued, stops were renamed/moved, or
      // reconciliation failed to pair rows (ADR-0011 Nachtrag 2026-09-27).
      logger.warn(
        { source: STATIC_DATA_SOURCE, message, reconciliation: stats, samples },
        'deletion guard blocked mass termination',
      )
      await recordSourceStale(db, STATIC_DATA_SOURCE, provider.providerId, message)
      await finishImportRun(db, importRunId, 'stale', counters, message)
      await pruneQuietly(db, params.importRunRetentionDays, logger)
      return 'stale'
    }

    // `recordsCreated` counts inserts only and `recordsChanged` every
    // match onto an existing row. Before the batch-planning rewrite
    // `created` also absorbed updates, which made the figure unreadable
    // once a renumbering turned every stop into an update.
    counters.recordsCreated = result.created
    counters.recordsChanged = result.updated
    counters.recordsSkipped = result.terminated

    await recordSourceSuccess(db, STATIC_DATA_SOURCE, provider.providerId)
    await finishImportRun(db, importRunId, 'success', counters)
    await pruneQuietly(db, params.importRunRetentionDays, logger)
    logger.info({ source: STATIC_DATA_SOURCE, ...result }, 'static data import completed')
    return 'success'
  } catch (err) {
    counters.technicalErrors += 1
    const message = err instanceof Error ? err.message : 'unknown error'
    logger.error({ err, source: STATIC_DATA_SOURCE }, 'static data import failed')
    await recordSourceError(db, STATIC_DATA_SOURCE, provider.providerId, message).catch(
      () => undefined,
    )
    await finishImportRun(db, importRunId, 'error', counters, message).catch(() => undefined)
    await pruneQuietly(db, params.importRunRetentionDays, logger)
    return 'error'
  }
}

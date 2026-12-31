// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import {
  findDivergedGroups,
  insertSplitDisruption,
  resolveLineIds,
} from '../../../modules/disruptions/disruptions-repository.js'
import type { ImportEntry } from '../../../modules/disruptions/disruptions-repository.js'
import { resolveGroupSplitDecisions } from '../../../modules/disruptions/domain/group-split.js'
import {
  validateDisruptionsFeed,
  validateNewsFeed,
} from '../../../modules/disruptions/domain/feed-validator.js'
import { normalizeEntry } from '../../../modules/disruptions/normalizer.js'
import type { RawDisruptionFeedEntry } from '../../../modules/disruptions/provider.js'
import { listModes } from '../../../modules/lines/lines-repository.js'
import { findOperatorBySlug } from '../../../modules/operators/operators-repository.js'
import { WL_NEWS_LOCK_KEY, WL_TRAFFIC_LOCK_KEY } from '../../../jobs/wiener-linien-lock-keys.js'
import { mapDisruptionsFeed, mapNewsFeed } from '../../../providers/wiener-linien/mapping.js'
import { WienerLinienDisruptionProvider } from '../../../providers/wiener-linien/wl-client.js'
import { withAdvisoryLock } from '../advisory-lock.js'
import type { DB } from '../types.js'
import { loadConfig } from '../../config/env.js'
import type { Config } from '../../config/env.js'
import { createLogger } from '../../logging/logger.js'
import { closeDb, createDb } from '../db.js'
import type { Kysely } from 'kysely'
import type { Logger } from 'pino'
import {
  parseSplitDivergedDisruptionsArgs,
  type ForceSplitArgs,
  type SplitDivergedDisruptionsArgs,
} from './split-diverged-disruptions-args.js'
import { buildConfirmedArgs, shouldPromptInteractively } from './interactive-cli.js'

const PROVIDER_ID = 'wiener-linien'

/**
 * `pnpm db:split-diverged-disruptions` — one-off backfill (ADR-0029) for
 * disruption groups that diverged (ADR-0028's "ghost lines" bug) before the
 * live per-tick kill-group check existed, or whose diverging member left
 * the Wiener Linien feed before it ever got a chance to reimport again —
 * the gap ADR-0028 itself documents as permanent for the live path alone.
 *
 * A pure DB scan can only ever *detect* divergence (see findDivergedGroups)
 * — no per-member title/description is persisted anywhere, so actually
 * materializing a split requires real content from either a live re-fetch
 * of the current WL feeds (--refetch) or an explicit, human-supplied
 * override (--force-split). Without one of those, --force is a no-op:
 * there is nothing here that can synthesize content for a row out of
 * grouping keys alone.
 *
 * Same dry-run-by-default / --force structure as the other one-off
 * maintenance CLIs in this directory (merge-duplicate-disruptions.ts,
 * backfill-news-media.ts): everything up to and including the actual
 * inserts always runs, --force just decides whether the transaction
 * commits or rolls back.
 */

class DryRunRollback extends Error {
  constructor() {
    super('dry run rollback')
    this.name = 'DryRunRollback'
  }
}

/** Re-fetches both live WL feeds and normalizes whichever requested external ids are still present in them — the only place content for a genuinely cold member can still come from (nothing is persisted per-member, see module doc). */
async function fetchLiveEntries(
  config: Config,
  operatorId: number,
  externalIds: string[],
): Promise<Map<string, ImportEntry>> {
  const wanted = new Set(externalIds)
  const found = new Map<string, ImportEntry>()
  if (wanted.size === 0) {
    return found
  }

  const provider = new WienerLinienDisruptionProvider({
    disruptionsFeedUrl: config.WL_DISRUPTIONS_FEED_URL,
    newsFeedUrl: config.WL_NEWS_FEED_URL,
    connectTimeoutMs: config.HTTP_CONNECT_TIMEOUT_MS,
    totalTimeoutMs: config.HTTP_TOTAL_TIMEOUT_MS,
    maxBytes: config.HTTP_MAX_RESPONSE_BYTES,
  })

  const feeds: Array<{
    source: 'wl_traffic' | 'wl_news'
    validate: (raw: unknown) => string[]
    map: (raw: unknown) => { entries: RawDisruptionFeedEntry[] }
  }> = [
    { source: 'wl_traffic', validate: validateDisruptionsFeed, map: mapDisruptionsFeed },
    { source: 'wl_news', validate: validateNewsFeed, map: mapNewsFeed },
  ]

  for (const feed of feeds) {
    const raw = await provider.fetchRawFeed(feed.source)
    if (raw === null || feed.validate(raw).length > 0) {
      continue
    }
    const batch = feed.map(raw)
    for (const rawEntry of batch.entries) {
      if (!wanted.has(rawEntry.externalId)) {
        continue
      }
      // Deliberately no media mirroring here (see module doc) — this is a
      // one-off maintenance path, not the regular news import; any images
      // in the description are mirrored normally the next time this
      // member reimports on a regular tick.
      const normalized = normalizeEntry(rawEntry, {
        providerId: PROVIDER_ID,
        operatorId,
        mediaUrlPrefix: config.MEDIA_URL_PREFIX,
      })
      found.set(rawEntry.externalId, { normalized })
    }
  }

  return found
}

function buildForceSplitEntries(
  config: Config,
  operatorId: number,
  categoryId: number,
  args: ForceSplitArgs,
): Map<string, ImportEntry> {
  const entries = new Map<string, ImportEntry>()
  for (const externalId of args.externalIds) {
    const raw: RawDisruptionFeedEntry = {
      externalId,
      title: args.title,
      descriptionHtml: args.descriptionHtml ?? args.description,
      categoryId,
      startTimeSeconds: args.startTime
        ? Math.floor(new Date(args.startTime).getTime() / 1000)
        : null,
      endTimeSeconds: null,
      resumeTimeSeconds: null,
      relatedLineNames: args.relatedLines,
      elevatorAttributes: null,
      providerMeta: {},
    }
    const normalized = normalizeEntry(raw, {
      providerId: PROVIDER_ID,
      operatorId,
      mediaUrlPrefix: config.MEDIA_URL_PREFIX,
    })
    entries.set(externalId, { normalized })
  }
  return entries
}

async function main(): Promise<void> {
  const suppliedArgv = process.argv.slice(2)
  const argv = shouldPromptInteractively(suppliedArgv)
    ? await buildConfirmedArgs(async (prompt) => {
        const result: string[] = []
        const publicId = await prompt.ask('Public-ID (leer = alle nur scannen): ')
        if (publicId) result.push('--only', publicId)
        const source = (
          await prompt.ask('Inhaltsquelle (none/refetch/manual; Standard none): ')
        ).toLowerCase()
        if (source === 'refetch') result.push('--refetch')
        if (source === 'manual') {
          result.push('--force-split', await prompt.ask('External-IDs (kommagetrennt): '))
          result.push('--title', await prompt.ask('Titel: '))
          result.push('--description', await prompt.ask('Beschreibung: '))
          result.push('--category-id', await prompt.ask('Kategorie-ID: '))
          const lines = await prompt.ask('Linien (kommagetrennt, optional): ')
          if (lines) result.push('--related-lines', lines)
          const start = await prompt.ask('Startzeit (ISO, optional): ')
          if (start) result.push('--start-time', start)
        }
        const apply = (await prompt.ask('Änderungen anwenden statt Dry-Run? (j/N): ')).toLowerCase()
        if (apply === 'j') result.push('--force')
        return result
      })
    : suppliedArgv
  const args = parseSplitDivergedDisruptionsArgs(argv)
  const config = loadConfig()
  const logger = createLogger(config)
  const db = createDb(config, { max: 2 })

  try {
    const operator = await findOperatorBySlug(db, 'wiener-linien')
    if (!operator) {
      throw new Error('Operator not seeded: wiener-linien')
    }

    // Holds both regular import jobs' advisory locks for the entire scan +
    // refetch + apply sequence, not just the final write transaction — the
    // scan result and any live-refetched content would otherwise still be
    // stale if a concurrent wl_traffic/wl_news tick reassigns or splits one
    // of these members while this (potentially slow, HTTP-refetching) run
    // is still computing its plan.
    const lockOutcome = await db
      .connection()
      .execute((connection) =>
        withAdvisoryLock(connection, WL_TRAFFIC_LOCK_KEY, () =>
          withAdvisoryLock(connection, WL_NEWS_LOCK_KEY, () =>
            runRepair(connection, config, logger, args, operator.id),
          ),
        ),
      )
    if (lockOutcome === 'locked') {
      logger.warn(
        'split-diverged-disruptions: a regular Wiener Linien import is currently running — skipped this run, try again once it finishes',
      )
      process.exitCode = 1
    }
  } finally {
    await closeDb(db)
  }
}

async function runRepair(
  db: Kysely<DB>,
  config: Config,
  logger: Logger,
  args: SplitDivergedDisruptionsArgs,
  operatorId: number,
): Promise<void> {
  const reports = await db.transaction().execute((trx) =>
    findDivergedGroups(trx, {
      providerId: PROVIDER_ID,
      onlyPublicId: args.onlyPublicId ?? undefined,
    }),
  )

  const actionable = reports.filter((r) => r.status !== 'ok')
  logger.info(
    { scanned: reports.length, actionable: actionable.length },
    'split-diverged-disruptions: scan complete',
  )
  for (const report of actionable) {
    logger.info(
      {
        publicId: report.publicId,
        status: report.status,
        legacyKeyExternalIds: report.legacyKeyExternalIds,
        members: report.members.map((m) => ({
          externalId: m.externalId,
          groupingKey: m.groupingKey,
        })),
      },
      'split-diverged-disruptions: group report',
    )
  }
  if (actionable.length === 0) {
    return
  }

  const contentByExternalId = new Map<string, ImportEntry>()

  if (args.refetch) {
    const wanted = [...new Set(actionable.flatMap((r) => r.members.map((m) => m.externalId)))]
    const live = await fetchLiveEntries(config, operatorId, wanted)
    logger.info(
      { requested: wanted.length, found: live.size },
      'split-diverged-disruptions: live refetch',
    )
    for (const [externalId, entry] of live) {
      contentByExternalId.set(externalId, entry)
    }
  }

  if (args.forceSplit) {
    const targetReport = actionable.find((report) => report.publicId === args.onlyPublicId)
    if (!targetReport) {
      throw new Error(
        `--force-split target "${args.onlyPublicId}" is not an actionable disruption group`,
      )
    }
    const memberIds = new Set(targetReport.members.map((member) => member.externalId))
    const unknownIds = args.forceSplit.externalIds.filter(
      (externalId) => !memberIds.has(externalId),
    )
    if (unknownIds.length > 0) {
      throw new Error(
        `--force-split external ID(s) are not members of disruption "${args.onlyPublicId}": ${unknownIds.join(', ')}`,
      )
    }
    const manual = buildForceSplitEntries(
      config,
      operatorId,
      args.forceSplit.categoryId,
      args.forceSplit,
    )
    // Explicit manual override wins over whatever --refetch happened to find.
    for (const [externalId, entry] of manual) {
      contentByExternalId.set(externalId, entry)
    }
  }

  const clustersToApply: Array<{ fromPublicId: string; entries: ImportEntry[] }> = []
  for (const report of actionable) {
    const freshKeyByExternalId = new Map<string, string>()
    for (const member of report.members) {
      const entry = contentByExternalId.get(member.externalId)
      if (entry) {
        freshKeyByExternalId.set(member.externalId, entry.normalized.groupingKey)
      }
    }
    const decisions = resolveGroupSplitDecisions(report.members, freshKeyByExternalId)
    let splittingIds = decisions.filter((d) => d.type === 'split').map((d) => d.externalId)
    // --force-split names the exact external ids to pull out, by hand,
    // overriding the algorithm's own "oldest member survives" heuristic —
    // that heuristic can pick the human-designated member as the survivor
    // (e.g. it happens to have the earliest first_seen_at), which would
    // otherwise silently drop it from splittingIds and discard the
    // manually supplied content for it.
    if (args.forceSplit && report.publicId === args.onlyPublicId) {
      splittingIds = [...new Set([...splittingIds, ...args.forceSplit.externalIds])]
    }
    if (splittingIds.length === 0) {
      continue
    }

    const withoutContent = splittingIds.filter((id) => !contentByExternalId.has(id))
    if (withoutContent.length > 0) {
      logger.warn(
        { publicId: report.publicId, externalIds: withoutContent },
        'split-diverged-disruptions: no content available for diverging member(s) — pass --refetch or --force-split to supply it',
      )
    }

    const byGroupingKey = new Map<string, ImportEntry[]>()
    for (const id of splittingIds) {
      const entry = contentByExternalId.get(id)
      if (!entry) {
        continue
      }
      const key = entry.normalized.groupingKey
      const list = byGroupingKey.get(key) ?? []
      list.push(entry)
      byGroupingKey.set(key, list)
    }
    for (const entries of byGroupingKey.values()) {
      clustersToApply.push({ fromPublicId: report.publicId, entries })
    }
  }

  if (clustersToApply.length === 0) {
    logger.info(
      'split-diverged-disruptions: nothing applicable yet — no content available (pass --refetch or --force-split)',
    )
    return
  }

  logger.info(
    { clusters: clustersToApply.length, dryRun: !args.force },
    args.force
      ? 'split-diverged-disruptions: applying'
      : 'split-diverged-disruptions: would apply (dry run)',
  )

  const modes = await listModes(db)
  const allLineNames = [
    ...new Set(
      clustersToApply.flatMap((c) => c.entries.flatMap((e) => e.normalized.relatedLineNames)),
    ),
  ]

  await db
    .transaction()
    .execute(async (trx) => {
      const lineIdByName = await resolveLineIds(trx, operatorId, modes, allLineNames)
      for (const cluster of clustersToApply) {
        const { disruptionId } = await insertSplitDisruption(trx, {
          entries: cluster.entries,
          lineIdByName,
          importRunId: null,
        })
        logger.info(
          {
            fromPublicId: cluster.fromPublicId,
            newDisruptionId: disruptionId,
            externalIds: cluster.entries.map((e) => e.normalized.externalId),
          },
          'split-diverged-disruptions: split applied',
        )
      }

      if (!args.force) {
        throw new DryRunRollback()
      }
    })
    .catch((err: unknown) => {
      if (!(err instanceof DryRunRollback)) {
        throw err
      }
    })

  if (!args.force) {
    logger.info('split-diverged-disruptions: dry run only — pass --force to apply')
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

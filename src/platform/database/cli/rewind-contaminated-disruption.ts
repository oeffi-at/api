// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { rewindContaminatedDisruption } from '../../../modules/disruptions/disruptions-repository.js'
import type { RewindContaminatedDisruptionResult } from '../../../modules/disruptions/disruptions-repository.js'
import { WL_NEWS_LOCK_KEY, WL_TRAFFIC_LOCK_KEY } from '../../../jobs/wiener-linien-lock-keys.js'
import { loadConfig } from '../../config/env.js'
import { createLogger } from '../../logging/logger.js'
import { withAdvisoryLock } from '../advisory-lock.js'
import { closeDb, createDb } from '../db.js'
import { buildConfirmedArgs, shouldPromptInteractively } from './interactive-cli.js'
import { parseRewindContaminatedDisruptionArgs } from './rewind-contaminated-disruption-args.js'

/**
 * `pnpm db:rewind-contaminated-disruption` — one-off repair (ADR-0024
 * follow-up) for a Disruption that already accumulated multiple unrelated
 * real-world events under one external_id before the continuity check
 * existed (see docs/adr/0024-external-id-reuse-and-disruption-identity.md).
 * ADR-0024's own live continuity check only ever prevents this going
 * forward — it never rewrites already-contaminated history.
 *
 * Deliberately generic rather than tailored to one known-contaminated
 * disruption: several real production disruptions share this same defect,
 * and the operator must supply the reviewed, feed-verified repair target
 * for each one individually (see disruptions-repository.ts's
 * rewindContaminatedDisruption doc for why this can't be auto-detected).
 * `pnpm db:report-contaminated-disruptions` (ADR-0037) prepares that review
 * and prints the matching dry-run command.
 *
 * `--split-off` (ADR-0037) moves the later versions into a new Disruption
 * with its own slug and hands the given external ids over to it, with their
 * timelines cut at the first moved version — instead of deleting the later
 * event's history. Without it, the later versions are deleted as before.
 *
 * Same dry-run-by-default / --force / both-WL-advisory-locks structure as
 * the other one-off maintenance CLIs in this directory
 * (reset-disruption-history.ts, split-diverged-disruptions.ts) — this tool
 * retires external_references and rewrites live disruption content exactly
 * like a regular import tick would, so it must never race with one.
 */

class DryRunRollback extends Error {}

/**
 * disruption_versions has no per-version snapshot of provider_meta or
 * disruption_impacts.kind_meta, so rewindContaminatedDisruption cannot
 * reconstruct the kept version's original values for either — printed on
 * every run (dry-run and applied) so an operator learns about this before
 * deciding whether to --force.
 */
function providerMetaWarning(relatedLinesGiven: boolean): string {
  const kindMetaNote = relatedLinesGiven
    ? '--related-lines was given, so disruption_impacts are being replaced — any existing kind_meta on them is lost.'
    : '--related-lines was not given, so existing disruption_impacts (and their kind_meta) are left untouched.'
  return (
    'rewind-contaminated-disruption: provider_meta is never restored and stays exactly as-is — ' +
    'it can still reflect the contaminating event (including relatedStops, which drives ADR-0023/' +
    "0027 monitor/location-scope visibility, not just cosmetic metadata). disruption_impacts' " +
    `kind_meta is equally not reconstructable from history: ${kindMetaNote} If this disruption is ` +
    'user-facing-relevant (e.g. elevator/monitor scoped), manually verify and re-sync provider_meta/' +
    'kind_meta after applying.'
  )
}

async function main(): Promise<void> {
  const suppliedArgv = process.argv.slice(2)
  const argv = shouldPromptInteractively(suppliedArgv)
    ? await buildConfirmedArgs(async (prompt) => {
        const result: string[] = []
        result.push('--only', await prompt.ask('Public-ID der kontaminierten Störung: '))
        result.push(
          '--keep-through-version',
          await prompt.ask('Letzte noch legitime Versionsnummer: '),
        )
        result.push(
          '--retire-external-ids',
          await prompt.ask('Zu retirierende External-IDs (kommagetrennt): '),
        )
        result.push('--category-id', await prompt.ask('Kategorie-ID der behaltenen Version: '))
        const lines = await prompt.ask('Linien der behaltenen Version (kommagetrennt, optional): ')
        if (lines) result.push('--related-lines', lines)
        const splitOff = (
          await prompt.ask(
            'Spätere Versionen als eigene Störung abtrennen statt löschen (--split-off)? (J/n): ',
          )
        ).toLowerCase()
        if (splitOff !== 'n') result.push('--split-off')
        // Shown before the "anwenden?" question below (and therefore also
        // before buildConfirmedArgs's own final "Mit JA" confirmation) so it
        // actually informs the decision, not just the resulting log line.
        process.stdout.write(`\n${providerMetaWarning(Boolean(lines))}\n\n`)
        const apply = (await prompt.ask('Änderungen anwenden statt Dry-Run? (j/N): ')).toLowerCase()
        if (apply === 'j') result.push('--force')
        return result
      })
    : suppliedArgv
  const args = parseRewindContaminatedDisruptionArgs(argv)
  const config = loadConfig()
  const logger = createLogger(config)
  const db = createDb(config, { max: 1 })

  try {
    // Non-interactive path's own point of no return — the interactive path
    // already showed this above, before its own confirmation prompts.
    if (!shouldPromptInteractively(suppliedArgv)) {
      logger.warn(providerMetaWarning(args.relatedLines !== undefined))
    }

    const outcome = await db.connection().execute((connection) =>
      withAdvisoryLock(connection, WL_TRAFFIC_LOCK_KEY, () =>
        withAdvisoryLock(connection, WL_NEWS_LOCK_KEY, async () => {
          let result: RewindContaminatedDisruptionResult | null = null
          await connection
            .transaction()
            .execute(async (trx) => {
              result = await rewindContaminatedDisruption(trx, {
                publicId: args.onlyPublicId,
                keepThroughVersion: args.keepThroughVersion,
                retireExternalIds: args.retireExternalIds,
                categoryId: args.categoryId,
                relatedLineNames: args.relatedLines,
                splitOff: args.splitOff,
                newCategoryId: args.newCategoryId,
              })
              if (!args.force) {
                throw new DryRunRollback()
              }
            })
            .catch((error: unknown) => {
              if (!(error instanceof DryRunRollback)) {
                throw error
              }
            })

          logger.info(
            { ...(result ?? {}), dryRun: !args.force },
            args.force
              ? 'rewind-contaminated-disruption: applied'
              : 'rewind-contaminated-disruption: would apply (dry run)',
          )
        }),
      ),
    )

    if (outcome === 'locked') {
      logger.warn(
        'rewind-contaminated-disruption: a Wiener Linien import is currently running — try again later',
      )
      process.exitCode = 1
    }
  } finally {
    await closeDb(db)
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

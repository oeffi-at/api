// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createInterface } from 'node:readline/promises'

import type { Kysely } from 'kysely'
import type { Logger } from 'pino'

import { translateSingleSource } from '../../../modules/disruptions/translation/translate-disruptions.js'
import { findTranslationRowsForDisruption } from '../../../modules/disruptions/translation/translation-lookup.js'
import { PUBLIC_TRANSLATION_LANGUAGE } from '../../../modules/disruptions/translation/translations-read.js'
import {
  checkRetranslatable,
  isRetranslationUnchanged,
  planAdminChange,
} from '../../../modules/translations/translation-admin.js'
import type { AdminAction } from '../../../modules/translations/translation-admin.js'
import {
  applyCacheRowChange,
  findCacheRowById,
  findConflictingCacheRow,
  listCacheRowsByQuality,
  loadWatermark,
  replaceMachineTranslation,
} from '../../../modules/translations/translation-cache-repository.js'
import type { TranslationCacheRow } from '../../../modules/translations/translation-cache-repository.js'
import { AzureTranslatorClient } from '../../../providers/azure-translator/azure-translator-client.js'
import { bumpCacheNamespaces } from '../../cache/job-cache.js'
import { loadConfig } from '../../config/env.js'
import type { Config } from '../../config/env.js'
import { resolveTranslationConfig } from '../../config/translation-config.js'
import { createLogger } from '../../logging/logger.js'
import { closeDb, createDb } from '../db.js'
import type { DB } from '../types.js'
import { buildConfirmedArgs, shouldPromptInteractively } from './interactive-cli.js'

/**
 * `pnpm db:translations` — review stored machine translations (ADR-0034).
 * There is deliberately no public admin API; this runs on the server only.
 *
 * Read-only: status, list, show. Every change (flag, suppress, activate,
 * set-review, replace, revert) is a dry run that prints before/after and
 * only writes with --force — same convention as the other maintenance
 * CLIs. Without arguments an interactive assistant asks for the change,
 * shows the preview, and applies it only after an exact JA.
 *
 * `retranslate` sends a stored source text to the translator once more
 * and replaces the machine text (current provider and policy, e.g. with
 * station names protected since policy 2). Its dry run already calls the
 * translator so the new text can be checked — counted against the daily
 * budget — but writes no translation. It needs the cronjob's .env.
 *
 * A written change invalidates the disruptions/monitor response cache
 * right away (namespace bump), so e.g. a suppression takes effect
 * immediately rather than after the TTL.
 */

const USAGE = `Usage:
  translations status
  translations list [--quality flagged|suppressed|active] [--limit N]
  translations show --id <id> | --disruption <public_id>
  translations flag --id <id> [--note "…"] [--force]
  translations suppress --id <id> [--note "…"] [--force]
  translations activate --id <id> [--force]
  translations set-review --id <id> --status machine|human_reviewed [--force]
  translations replace --id <id> --text "…" [--force]
  translations revert --id <id> [--force]
  translations retranslate --id <id> | --disruption <public_id> [--force]`

const WRITE_ACTIONS = ['flag', 'suppress', 'activate', 'set-review', 'replace', 'revert'] as const
const INTERACTIVE_ACTIONS = [...WRITE_ACTIONS, 'retranslate'] as const

function flag(argv: string[], name: string): string | null {
  const index = argv.indexOf(name)
  const value = index === -1 ? undefined : argv[index + 1]
  return value === undefined || value.startsWith('--') ? null : value
}

function readId(argv: string[]): number {
  const raw = flag(argv, '--id')
  const id = Number(raw)
  if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error('--id <positive integer> is required')
  }
  return id
}

function readAction(argv: string[]): AdminAction {
  const note = flag(argv, '--note')
  switch (argv[0]) {
    case 'flag':
      return { kind: 'flag', note }
    case 'suppress':
      return { kind: 'suppress', note }
    case 'activate':
      return { kind: 'activate' }
    case 'set-review': {
      const status = flag(argv, '--status')
      if (status !== 'machine' && status !== 'human_reviewed') {
        throw new Error(
          '--status must be machine or human_reviewed (human_edited only via replace)',
        )
      }
      return { kind: 'set-review', status }
    }
    case 'replace': {
      const text = flag(argv, '--text')
      if (!text) throw new Error('--text is required')
      return { kind: 'replace', text }
    }
    case 'revert':
      return { kind: 'revert' }
    default:
      throw new Error(USAGE)
  }
}

function describe(row: TranslationCacheRow): Record<string, unknown> {
  return {
    id: row.id,
    provider: row.translation_provider,
    policy: row.policy_version,
    format: row.format,
    review: row.review_status,
    quality: row.quality_status,
    note: row.quality_note,
    generatedAt: row.generated_at.toISOString(),
    source: row.source_text,
    translation: row.translated_text,
  }
}

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

async function interactiveArgs(): Promise<string[]> {
  const readline = createInterface({ input: process.stdin, output: process.stdout })
  const ask = async (question: string) => (await readline.question(question)).trim()
  try {
    const action = await ask(`Aktion (${INTERACTIVE_ACTIONS.join('/')}): `)
    if (action === 'retranslate') {
      const target = await ask('Übersetzungs-ID oder Störungs-ID (public_id): ')
      return [action, /^\d+$/.test(target) ? '--id' : '--disruption', target]
    }
    const argv = [action, '--id', await ask('Übersetzungs-ID: ')]
    if (action === 'flag' || action === 'suppress') {
      const note = await ask('Notiz (optional): ')
      if (note) argv.push('--note', note)
    } else if (action === 'set-review') {
      argv.push('--status', await ask('Status (machine/human_reviewed): '))
    } else if (action === 'replace') {
      argv.push('--text', await ask('Neuer Text (bei HTML-Einträgen HTML): '))
    }
    // No confirmation yet: the before/after preview and the binding JA
    // follow once the change has been validated against the stored row.
    return argv
  } finally {
    readline.close()
  }
}

async function main(): Promise<void> {
  const supplied = process.argv.slice(2)
  const interactive = shouldPromptInteractively(supplied)
  const argv = interactive ? await interactiveArgs() : supplied
  const command = argv[0]

  const config = loadConfig()
  const logger = createLogger(config)
  const db = createDb(config, { max: 1 })
  try {
    if (command === 'status') {
      const watermark = await loadWatermark(db, PUBLIC_TRANSLATION_LANGUAGE)
      const counts = await db
        .selectFrom('translation_cache')
        .select(['review_status', 'quality_status', ({ fn }) => fn.countAll<string>().as('count')])
        .groupBy(['review_status', 'quality_status'])
        .execute()
      const usage = await db
        .selectFrom('translation_usage')
        .selectAll()
        .orderBy('usage_date', 'desc')
        .limit(7)
        .execute()
      const failures = await db
        .selectFrom('translation_failures')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .executeTakeFirst()
      print({
        watermark: watermark ?? 'not activated yet — nothing is eligible',
        translations: counts.map((c) => ({ ...c, count: Number(c.count) })),
        failures: Number(failures?.count ?? 0),
        usageLast7Days: usage,
      })
      return
    }

    if (command === 'list') {
      const quality = flag(argv, '--quality') ?? 'flagged'
      if (quality !== 'flagged' && quality !== 'suppressed' && quality !== 'active') {
        throw new Error('--quality must be flagged, suppressed or active')
      }
      const limit = Number(flag(argv, '--limit') ?? 50)
      print((await listCacheRowsByQuality(db, quality, limit)).map(describe))
      return
    }

    if (command === 'show') {
      const publicId = flag(argv, '--disruption')
      if (publicId) {
        const rows = await findTranslationRowsForDisruption(db, publicId)
        if (!rows) throw new Error(`No disruption with public id ${publicId}`)
        print({ current: rows.current.map(describe), history: rows.history.map(describe) })
        return
      }
      const row = await findCacheRowById(db, readId(argv))
      if (!row) throw new Error('No translation with this id')
      print(describe(row))
      return
    }

    if (command === 'retranslate') {
      await retranslate({ db, config, logger, argv, interactive })
      return
    }

    if (!WRITE_ACTIONS.includes(command as (typeof WRITE_ACTIONS)[number])) {
      throw new Error(USAGE)
    }
    const id = readId(argv)
    const row = await findCacheRowById(db, id)
    if (!row) throw new Error(`No translation with id ${id}`)
    const plan = planAdminChange(row, readAction(argv), config.MEDIA_URL_PREFIX)
    if (!plan.ok) throw new Error(`Rejected: ${plan.reason}`)

    print({ before: describe(row), change: plan.change })
    let force = argv.includes('--force')
    if (interactive) {
      await buildConfirmedArgs(async () => [...argv, '--force'])
      force = true
    }
    if (!force) {
      process.stdout.write('Dry run — nothing written. Re-run with --force to apply.\n')
      return
    }
    await applyCacheRowChange(db, id, plan.change)
    await bumpCacheNamespaces(config, logger, ['disruptions', 'monitor'])
    logger.info({ translationId: id, command }, 'translation updated')
  } finally {
    await closeDb(db)
  }
}

function retranslationHints(row: TranslationCacheRow): { hints?: string[] } {
  const hints: string[] = []
  if (row.review_status === 'human_reviewed') {
    hints.push('review status human_reviewed lapses — the new text is machine again')
  }
  if (row.quality_status !== 'active') {
    hints.push(
      `quality stays ${row.quality_status} — check the new text, then \`activate --id ${row.id}\``,
    )
  }
  return hints.length > 0 ? { hints } : {}
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code: unknown }).code === '23505'
  )
}

async function retranslate(ctx: {
  db: Kysely<DB>
  config: Config
  logger: Logger
  argv: string[]
  interactive: boolean
}): Promise<void> {
  const { db, config, logger, argv } = ctx
  const resolved = resolveTranslationConfig(config)
  if (!resolved.enabled) {
    throw new Error(
      `Machine translation is not configured here (${resolved.reason}). ` +
        'Run with the configuration of the import job: node --env-file=.env …',
    )
  }
  const { settings } = resolved

  let rows: TranslationCacheRow[]
  const publicId = flag(argv, '--disruption')
  if (publicId && argv.includes('--id')) {
    throw new Error('Use either --id or --disruption, not both')
  }
  if (publicId) {
    const found = await findTranslationRowsForDisruption(db, publicId)
    if (!found) throw new Error(`No disruption with public id ${publicId}`)
    rows = [...new Map([...found.current, ...found.history].map((r) => [r.id, r])).values()]
    if (rows.length === 0) {
      throw new Error(
        'No stored translation for this disruption — nothing to retranslate. ' +
          'Texts from before the activation are never translated (ADR-0034 §4).',
      )
    }
  } else {
    const row = await findCacheRowById(db, readId(argv))
    if (!row) throw new Error('No translation with this id')
    rows = [row]
  }

  const provider = new AzureTranslatorClient({
    endpoint: settings.azure.endpoint,
    subscriptionKey: settings.azure.subscriptionKey,
    region: settings.azure.region,
    timeoutMs: settings.timeoutMs,
    maxBytes: config.HTTP_MAX_RESPONSE_BYTES,
    batchSize: settings.batchSize,
  })
  const target = {
    translationProvider: provider.providerId,
    policyVersion: settings.policyVersion,
  }

  const planned: Array<{ row: TranslationCacheRow; translatedText: string }> = []
  const skipped: Array<{ id: number; reason: string }> = []
  const unchanged: number[] = []
  for (const row of rows) {
    const check = checkRetranslatable(row, await findConflictingCacheRow(db, row, target))
    if (!check.ok) {
      skipped.push({ id: row.id, reason: check.reason })
      continue
    }
    const result = await translateSingleSource(
      { db, provider, settings, mediaUrlPrefix: config.MEDIA_URL_PREFIX },
      { format: row.format, text: row.source_text },
    )
    if (!result.ok) {
      skipped.push({ id: row.id, reason: result.reason })
      continue
    }
    if (isRetranslationUnchanged(row, result.translatedText, target)) {
      unchanged.push(row.id)
      continue
    }
    planned.push({ row, translatedText: result.translatedText })
  }

  print({
    retranslate: planned.map(({ row, translatedText }) => ({
      before: describe(row),
      after: {
        provider: target.translationProvider,
        policy: target.policyVersion,
        review: 'machine',
        translation: translatedText,
      },
      ...retranslationHints(row),
    })),
    unchanged,
    skipped,
  })
  if (planned.length === 0) {
    process.stdout.write('Nothing to write.\n')
    if (skipped.length > 0) process.exitCode = 1
    return
  }

  let force = argv.includes('--force')
  if (ctx.interactive) {
    await buildConfirmedArgs(async () => [...argv, '--force'])
    force = true
  }
  if (!force) {
    process.stdout.write(
      'Dry run — no translation written (the translator was called; usage is counted). ' +
        'Re-run with --force to apply; that translates once more.\n',
    )
    return
  }

  let written = 0
  for (const { row, translatedText } of planned) {
    let applied: boolean
    try {
      applied = await replaceMachineTranslation(db, row, { ...target, translatedText })
    } catch (error) {
      // The regular job inserted a row with the target key in the meantime.
      if (!isUniqueViolation(error)) throw error
      applied = false
    }
    if (applied) {
      written++
    } else {
      process.stderr.write(`Translation ${row.id} changed meanwhile — left as it is.\n`)
      process.exitCode = 1
    }
  }
  if (written > 0) {
    await bumpCacheNamespaces(config, logger, ['disruptions', 'monitor'])
  }
  logger.info(
    { translationIds: planned.map((p) => p.row.id), written, command: 'retranslate' },
    'translations retranslated',
  )
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})

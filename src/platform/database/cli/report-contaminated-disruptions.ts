// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'

import { findContaminatedDisruptions } from '../../../modules/disruptions/disruptions-repository.js'
import type { ContaminationCandidate } from '../../../modules/disruptions/disruptions-repository.js'
import { loadConfig } from '../../config/env.js'
import { closeDb, createDb } from '../db.js'
import { parseReportContaminatedDisruptionsArgs } from './report-contaminated-disruptions-args.js'

/**
 * `pnpm db:report-contaminated-disruptions` — ADR-0037 read-only report of
 * Disruptions whose version history mixes more than one real event
 * (findContaminatedDisruptions). Never writes: it runs in a READ ONLY
 * transaction and has no --force.
 *
 * For every candidate it prints the evidence (segments, versions on either
 * side of the cut, members incl. retired ones, key versions, presence) and
 * a ready-made `rewind-contaminated-disruption --split-off` command WITHOUT
 * --force — applying a repair stays a separate, manual, reviewed step.
 */

function iso(date: Date | null): string {
  return date === null ? '—' : date.toISOString()
}

function rewindCommand(candidate: ContaminationCandidate): string {
  const cut = candidate.plan.cut!
  const retire = candidate.proposedMoves.map((move) => move.externalId).join(',') || '<prüfen>'
  return [
    'node --env-file=.env dist/platform/database/cli/rewind-contaminated-disruption.js',
    `--only ${candidate.publicId}`,
    `--keep-through-version ${cut.keepThroughVersion}`,
    `--retire-external-ids ${retire}`,
    `--category-id ${candidate.categoryId}`,
    '--split-off',
  ].join(' ')
}

function printCandidate(candidate: ContaminationCandidate, notices: string[]): void {
  const cut = candidate.plan.cut!
  const out: string[] = []
  out.push(
    `\n=== ${candidate.publicId} (id ${candidate.disruptionId}, ${candidate.status}, Kategorie ${candidate.categoryId}, Linien ${candidate.lineNames.join(', ') || '—'})`,
  )
  out.push(
    `Divergenz: Version ${cut.firstForeignVersion} ab ${iso(cut.divergedAt)} (import_run ${cut.divergedImportRunId ?? '—'}); behalten bis Version ${cut.keepThroughVersion}`,
  )
  if (candidate.plan.alternating) {
    out.push(
      'ACHTUNG: alternierende Historie — eine Ursache kehrt wieder. Manuell prüfen, keine Kette automatischer Schnitte.',
    )
  }
  out.push('Erkannte Segmente:')
  for (const segment of candidate.plan.segments) {
    out.push(
      `  v${segment.fromVersion}–v${segment.toVersion}: ${segment.causes.join(', ') || '(keine Ursache erkannt)'}`,
    )
  }
  out.push(`Versionen vor dem Schnitt (${candidate.versionsBefore.length}):`)
  for (const v of candidate.versionsBefore)
    out.push(`  v${v.versionNo} ${iso(v.validFrom)} ${JSON.stringify(v.title)}`)
  out.push(`Versionen nach dem Schnitt (${candidate.versionsAfter.length}, würden verschoben):`)
  for (const v of candidate.versionsAfter)
    out.push(`  v${v.versionNo} ${iso(v.validFrom)} ${JSON.stringify(v.title)}`)
  out.push('Mitglieder (external_references):')
  for (const m of candidate.members) {
    out.push(
      `  ${m.externalId}: first_seen ${iso(m.firstSeenAt)}, last_seen ${iso(m.lastSeenAt)}, retired ${iso(m.retiredAt)}, key ${m.groupingKeyVersion ?? 'null'}, presence ${m.presence ?? 'unbekannt'}, content ${m.content ? JSON.stringify(m.content.title) : 'unbekannt'}`,
    )
  }
  out.push(
    `Geplante neue public_id (Muster, Code wird bei der Reparatur neu gewürfelt): ${candidate.plannedPublicId}`,
  )
  out.push('Zu verschiebende External-IDs:')
  if (candidate.proposedMoves.length === 0) out.push('  (keine — manuell prüfen)')
  for (const move of candidate.proposedMoves) {
    out.push(
      `  ${move.externalId} (${move.basis === 'member-content' ? 'Member-Content nennt das spätere Ereignis' : 'heuristisch: nach dem Schnitt noch gesehen'})`,
    )
  }
  out.push(
    `Letzter Import-Lauf vor dem Schnitt: ${candidate.lastImportRunBeforeCut ? `${candidate.lastImportRunBeforeCut.id} (${iso(candidate.lastImportRunBeforeCut.startedAt)})` : '— (last_seen_at des alten Refs wird approximiert)'}`,
  )
  if (notices.length > 0) {
    out.push(
      `Redaktionelle Hinweise auf diese public_id (bleiben am alten Slug, prüfen): ${notices.join(', ')}`,
    )
  }
  out.push(`Dry-Run: ${rewindCommand(candidate)}`)
  process.stdout.write(`${out.join('\n')}\n`)
}

async function main(): Promise<void> {
  const args = parseReportContaminatedDisruptionsArgs(process.argv.slice(2))
  const config = loadConfig()
  const db = createDb(config, { max: 1 })

  try {
    await db.transaction().execute(async (trx) => {
      await sql`SET TRANSACTION READ ONLY`.execute(trx)
      const candidates = await findContaminatedDisruptions(trx, {
        providerId: 'wiener-linien',
        onlyPublicId: args.onlyPublicId,
        since: args.since,
      })

      const noticesByPublicId = new Map<string, string[]>()
      if (candidates.length > 0) {
        const notices = await trx
          .selectFrom('editorial_notices')
          .select(['id', 'scope_id'])
          .where('scope_type', '=', 'disruption')
          .execute()
        const wanted = new Set(candidates.map((c) => c.publicId))
        for (const notice of notices) {
          if (notice.scope_id === null || !wanted.has(notice.scope_id)) continue
          const list = noticesByPublicId.get(notice.scope_id) ?? []
          list.push(String(notice.id))
          noticesByPublicId.set(notice.scope_id, list)
        }
      }

      if (args.json) {
        process.stdout.write(
          `${JSON.stringify(
            candidates.map((c) => ({
              ...c,
              editorialNoticeIds: noticesByPublicId.get(c.publicId) ?? [],
              dryRunCommand: rewindCommand(c),
            })),
            null,
            2,
          )}\n`,
        )
        return
      }
      process.stdout.write(`${candidates.length} Kandidat(en) mit vermischter Historie.\n`)
      for (const candidate of candidates) {
        printCandidate(candidate, noticesByPublicId.get(candidate.publicId) ?? [])
      }
    })
  } finally {
    await closeDb(db)
  }
}

main().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely } from 'kysely'

import type { DB } from '../../types.js'
import { formatVienna } from '../../../time/vienna-date-input.js'

/**
 * „Status“ im Wartungsmenü: Betriebszustand auf einen Blick,
 * nur lesend. Abfrage (loadStatus) und Text (formatStatus) getrennt, damit
 * der Text ohne Datenbank testbar ist.
 */

export interface SourceStatusRow {
  source: string
  status: string
  lastSuccessAt: Date | null
  message: string | null
}

export interface LastRunRow {
  source: string
  status: string
  startedAt: Date
  finishedAt: Date | null
  created: number
  changed: number
  validationErrors: number
  technicalErrors: number
}

export interface StatusSnapshot {
  now: Date
  appVersion: string
  envFile: string | null
  redisConfigured: boolean
  sources: SourceStatusRow[]
  lastRuns: LastRunRow[]
  activeByProvider: Array<{ providerId: string; count: number }>
  activeEditorialNotices: number
  campaignTitles: number
}

export async function loadStatus(
  db: Kysely<DB>,
  base: Pick<StatusSnapshot, 'now' | 'appVersion' | 'envFile' | 'redisConfigured'>,
): Promise<StatusSnapshot> {
  const [sources, lastRuns, active, notices, campaigns] = await Promise.all([
    db
      .selectFrom('source_status')
      .select(['source', 'status', 'last_success_at', 'message'])
      .orderBy('source')
      .execute(),
    db
      .selectFrom('import_runs')
      .distinctOn('source')
      .select([
        'source',
        'status',
        'started_at',
        'finished_at',
        'records_created',
        'records_changed',
        'validation_errors',
        'technical_errors',
      ])
      .orderBy('source')
      .orderBy('started_at', 'desc')
      .execute(),
    db
      .selectFrom('disruptions')
      .select(['provider_id', sql<string>`count(*)`.as('count')])
      .where('status', '=', 'active')
      .groupBy('provider_id')
      .orderBy('provider_id')
      .execute(),
    db
      .selectFrom('editorial_notices')
      .select(sql<string>`count(*)`.as('count'))
      .where('enabled', '=', true)
      .where((eb) => eb.or([eb('valid_from', 'is', null), eb('valid_from', '<=', base.now)]))
      .where((eb) => eb.or([eb('valid_until', 'is', null), eb('valid_until', '>', base.now)]))
      .executeTakeFirstOrThrow(),
    db
      .selectFrom('campaign_titles')
      .select(sql<string>`count(*)`.as('count'))
      .executeTakeFirstOrThrow(),
  ])
  return {
    ...base,
    sources: sources.map((s) => ({
      source: s.source,
      status: s.status,
      lastSuccessAt: s.last_success_at ? new Date(s.last_success_at) : null,
      message: s.message,
    })),
    lastRuns: lastRuns.map((r) => ({
      source: r.source,
      status: r.status,
      startedAt: new Date(r.started_at),
      finishedAt: r.finished_at ? new Date(r.finished_at) : null,
      created: Number(r.records_created),
      changed: Number(r.records_changed),
      validationErrors: Number(r.validation_errors),
      technicalErrors: Number(r.technical_errors),
    })),
    activeByProvider: active.map((a) => ({ providerId: a.provider_id, count: Number(a.count) })),
    activeEditorialNotices: Number(notices.count),
    campaignTitles: Number(campaigns.count),
  }
}

/** „vor 4 min“, „vor 3 h“, „vor 2 Tagen“. */
export function ago(date: Date, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - date.getTime()) / 60_000))
  if (minutes < 60) return `vor ${minutes} min`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `vor ${hours} h`
  return `vor ${Math.round(hours / 24)} Tagen`
}

/** Eine Quelle gilt als auffällig, wenn sie nicht ok ist oder ihr letzter Lauf Fehler hatte. */
export function warnings(snapshot: StatusSnapshot): string[] {
  const out: string[] = []
  for (const s of snapshot.sources) {
    if (s.status !== 'ok') out.push(`${s.source}: ${s.status}${s.message ? ` (${s.message})` : ''}`)
  }
  for (const r of snapshot.lastRuns) {
    if (r.status === 'error' || r.technicalErrors > 0) {
      out.push(`${r.source}: letzter Lauf ${r.status}, ${r.technicalErrors} technische Fehler`)
    } else if (
      r.status === 'running' &&
      snapshot.now.getTime() - r.startedAt.getTime() > 30 * 60_000
    ) {
      out.push(
        `${r.source}: Lauf seit ${ago(r.startedAt, snapshot.now).replace('vor ', '')} nicht beendet`,
      )
    }
  }
  return out
}

export function formatStatus(snapshot: StatusSnapshot): string {
  const { now } = snapshot
  const lines: string[] = [
    `Stand ${formatVienna(now)} · API ${snapshot.appVersion}`,
    `Konfiguration: ${snapshot.envFile ?? 'nur Umgebungsvariablen'} · Redis: ${snapshot.redisConfigured ? 'ja' : 'nein'}`,
    '',
    'Quellen:',
  ]
  const runBySource = new Map(snapshot.lastRuns.map((r) => [r.source, r]))
  const names = [
    ...new Set([...snapshot.sources.map((s) => s.source), ...runBySource.keys()]),
  ].sort()
  if (names.length === 0) lines.push('  (noch keine Importläufe)')
  for (const name of names) {
    const status = snapshot.sources.find((s) => s.source === name)
    const run = runBySource.get(name)
    const parts = [`  ${name.padEnd(28)} ${(status?.status ?? '–').padEnd(6)}`]
    if (status?.lastSuccessAt) parts.push(`erfolgreich ${ago(status.lastSuccessAt, now)}`)
    if (run) {
      parts.push(
        `letzter Lauf ${ago(run.startedAt, now)}: ${run.status}, +${run.created} neu, ${run.changed} geändert` +
          (run.validationErrors > 0 ? `, ${run.validationErrors} ungültig` : '') +
          (run.technicalErrors > 0 ? `, ${run.technicalErrors} Fehler` : ''),
      )
    }
    lines.push(parts.join(' · '))
  }
  lines.push('')
  const active = snapshot.activeByProvider.map((a) => `${a.providerId} ${a.count}`).join(', ')
  lines.push(`Aktive Störungen: ${active || 'keine'}`)
  lines.push(
    `Redaktionelle Hinweise aktiv: ${snapshot.activeEditorialNotices} · als Aktion gekennzeichnete Texte: ${snapshot.campaignTitles}`,
  )
  const open = warnings(snapshot)
  lines.push('')
  lines.push(open.length === 0 ? 'Keine Warnungen.' : `Warnungen (${open.length}):`)
  for (const w of open) lines.push(`  ! ${w}`)
  return lines.join('\n')
}

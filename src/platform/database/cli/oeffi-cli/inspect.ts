// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'kysely'
import type { Kysely } from 'kysely'

import { SLUG_V3_ALPHABET, SLUG_V3_PATTERN } from '../../../../modules/disruptions/domain/slug.js'
import type { DB } from '../../types.js'
import { formatVienna } from '../../../time/vienna-date-input.js'
import { truncate } from './format.js'

/**
 * „Störung untersuchen“ im Wartungsmenü, nur lesend: statt
 * eines eigenen SQL-Skripts je Rückfrage (26E doppelt, Linie 12 hängt, …)
 * zeigt es zu einer Störung Versionen, Quell-IDs (Slots), Linien, Vorfall
 * und Weiterleitungen. Übersetzungen zeigt der Punkt „Übersetzungen“.
 *
 * Gesucht wird nach public_id, Code eines v3-Slugs (ADR-0051), alter
 * Legacy-ID (Weiterleitung), Vorfall-ID oder Wörtern im Titel.
 */

export interface Candidate {
  id: number
  publicId: string
  title: string
  status: string
  firstSeenAt: Date
}

const CANDIDATE_LIMIT = 15
const V3_CODE = new RegExp(`^[${SLUG_V3_ALPHABET}]{5}$`)

function toCandidate(row: {
  id: number
  public_id: string
  title: string
  status: string
  first_seen_at: Date | string
}): Candidate {
  return {
    id: Number(row.id),
    publicId: row.public_id,
    title: row.title,
    status: row.status,
    firstSeenAt: new Date(row.first_seen_at),
  }
}

export async function findDisruptions(db: Kysely<DB>, query: string): Promise<Candidate[]> {
  const q = query.trim()
  if (!q) return []
  const base = () =>
    db
      .selectFrom('disruptions')
      .select([
        'disruptions.id',
        'disruptions.public_id',
        'disruptions.title',
        'disruptions.status',
        'disruptions.first_seen_at',
      ])

  const exact = await base().where('disruptions.public_id', '=', q).execute()
  if (exact.length > 0) return exact.map(toCandidate)

  if (V3_CODE.test(q)) {
    const byCode = await base()
      .where(sql<boolean>`disruptions.public_id ~ ${SLUG_V3_PATTERN}`)
      .where(sql<string>`right(disruptions.public_id, 5)`, '=', q)
      .execute()
    if (byCode.length > 0) return byCode.map(toCandidate)
  }

  const redirected = await base()
    .innerJoin('disruption_redirects', 'disruption_redirects.disruption_id', 'disruptions.id')
    .where('disruption_redirects.legacy_id', '=', q)
    .execute()
  if (redirected.length > 0) return redirected.map(toCandidate)

  const incident = await base()
    .innerJoin('incidents', 'incidents.id', 'disruptions.incident_id')
    .where('incidents.public_id', '=', q)
    .orderBy('disruptions.first_seen_at')
    .execute()
  if (incident.length > 0) return incident.map(toCandidate)

  const words = q.split(/\s+/).filter(Boolean)
  let search = base()
  for (const word of words) {
    search = search.where(
      'disruptions.title',
      'ilike',
      `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`,
    )
  }
  const byTitle = await search
    .orderBy('disruptions.first_seen_at', 'desc')
    .limit(CANDIDATE_LIMIT)
    .execute()
  return byTitle.map(toCandidate)
}

export interface Inspection {
  id: number
  publicId: string
  providerId: string
  kind: string
  categoryId: number
  status: string
  isNews: boolean
  isStopChange: boolean
  title: string
  startTime: Date | null
  endTime: Date | null
  firstSeenAt: Date
  lastChangedAt: Date
  deletedAt: Date | null
  groupingKey: string
  lines: string[]
  incident: {
    publicId: string
    title: string
    members: Array<{ publicId: string; status: string; title: string }>
  } | null
  versions: Array<{
    versionNo: number
    validFrom: Date
    status: string
    title: string
    importRunId: number | null
  }>
  references: Array<{
    externalId: string
    firstSeenAt: Date
    lastSeenAt: Date
    retiredAt: Date | null
    isPresent: boolean | null
  }>
  redirectsFrom: string[]
}

const VERSION_LIMIT = 20

export async function inspectDisruption(db: Kysely<DB>, id: number): Promise<Inspection> {
  const d = await db
    .selectFrom('disruptions')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirstOrThrow()

  const [lines, versions, references, redirects, incident] = await Promise.all([
    db
      .selectFrom('disruption_impacts')
      .leftJoin('lines', 'lines.id', 'disruption_impacts.line_id')
      .select('lines.name')
      .where('disruption_impacts.disruption_id', '=', id)
      .orderBy('disruption_impacts.sort_order')
      .execute(),
    db
      .selectFrom('disruption_versions')
      .select(['version_no', 'valid_from', 'status', 'title', 'import_run_id'])
      .where('disruption_id', '=', id)
      .orderBy('version_no', 'desc')
      .limit(VERSION_LIMIT)
      .execute(),
    db
      .selectFrom('external_references')
      .leftJoin(
        'disruption_member_state',
        'disruption_member_state.external_reference_id',
        'external_references.id',
      )
      .select([
        'external_references.external_id',
        'external_references.first_seen_at',
        'external_references.last_seen_at',
        'external_references.retired_at',
        'disruption_member_state.is_present',
      ])
      .where('external_references.entity_type', '=', 'disruption')
      .where('external_references.entity_id', '=', id)
      .orderBy('external_references.first_seen_at')
      .execute(),
    db
      .selectFrom('disruption_redirects')
      .select('legacy_id')
      .where('disruption_id', '=', id)
      .execute(),
    d.incident_id === null
      ? Promise.resolve(null)
      : db
          .selectFrom('incidents')
          .select(['id', 'public_id', 'title'])
          .where('id', '=', d.incident_id)
          .executeTakeFirst(),
  ])

  const members = incident
    ? await db
        .selectFrom('disruptions')
        .select(['public_id', 'status', 'title'])
        .where('incident_id', '=', incident.id)
        .orderBy('first_seen_at')
        .execute()
    : []

  const date = (value: Date | string | null) => (value === null ? null : new Date(value))
  return {
    id: Number(d.id),
    publicId: d.public_id,
    providerId: d.provider_id,
    kind: d.kind,
    categoryId: d.category_id,
    status: d.status,
    isNews: d.is_news,
    isStopChange: d.is_stop_change,
    title: d.title,
    startTime: date(d.start_time),
    endTime: date(d.end_time),
    firstSeenAt: new Date(d.first_seen_at),
    lastChangedAt: new Date(d.last_changed_at),
    deletedAt: date(d.deleted_at),
    groupingKey: d.grouping_key,
    lines: lines.map((l) => l.name ?? '–'),
    incident: incident
      ? {
          publicId: incident.public_id,
          title: incident.title,
          members: members.map((m) => ({
            publicId: m.public_id,
            status: m.status,
            title: m.title,
          })),
        }
      : null,
    versions: versions.map((v) => ({
      versionNo: v.version_no,
      validFrom: new Date(v.valid_from),
      status: v.status,
      title: v.title,
      importRunId: v.import_run_id,
    })),
    references: references.map((r) => ({
      externalId: r.external_id,
      firstSeenAt: new Date(r.first_seen_at),
      lastSeenAt: new Date(r.last_seen_at),
      retiredAt: date(r.retired_at),
      isPresent: r.is_present,
    })),
    redirectsFrom: redirects.map((r) => r.legacy_id),
  }
}

const oneLine = (text: string, max = 70) => truncate(text.replace(/\s+/g, ' ').trim(), max)
const when = (date: Date | null) => (date ? formatVienna(date) : '–')

export function formatCandidate(c: Candidate): string {
  return `${c.publicId} · ${c.status} · ${formatVienna(c.firstSeenAt)} · ${oneLine(c.title, 50)}`
}

export function formatInspection(i: Inspection): string {
  const lines: string[] = [
    `${i.publicId} (id ${i.id}) · ${i.providerId} · ${i.kind} · Kategorie ${i.categoryId} · ${i.status}` +
      (i.isNews ? ' · News' : '') +
      (i.isStopChange ? ' · Haltestellenänderung' : ''),
    `Titel: ${oneLine(i.title, 100)}`,
    `Linien: ${i.lines.join(', ') || '–'}`,
    `Beginn ${when(i.startTime)} · Ende ${when(i.endTime)}`,
    `Zuerst gesehen ${when(i.firstSeenAt)} · zuletzt geändert ${when(i.lastChangedAt)}` +
      (i.deletedAt ? ` · beendet ${when(i.deletedAt)}` : ''),
    `Gruppierungsschlüssel: ${i.groupingKey}`,
  ]
  if (i.redirectsFrom.length > 0) lines.push(`Weiterleitungen von: ${i.redirectsFrom.join(', ')}`)

  lines.push(
    '',
    i.incident ? `Vorfall ${i.incident.publicId}: ${oneLine(i.incident.title)}` : 'Kein Vorfall.',
  )
  for (const m of i.incident?.members ?? []) {
    lines.push(
      `  ${m.publicId === i.publicId ? '→' : ' '} ${m.publicId} · ${m.status} · ${oneLine(m.title, 50)}`,
    )
  }

  lines.push('', `Quell-IDs (${i.references.length}):`)
  for (const r of i.references) {
    const state = r.retiredAt
      ? `abgelöst ${when(r.retiredAt)}`
      : r.isPresent === false
        ? 'fehlt im Feed'
        : 'im Feed'
    lines.push(`  ${r.externalId} · ${state} · ${when(r.firstSeenAt)} bis ${when(r.lastSeenAt)}`)
  }

  lines.push(
    '',
    `Versionen (neueste zuerst${i.versions.length === VERSION_LIMIT ? `, die letzten ${VERSION_LIMIT}` : ''}):`,
  )
  for (const v of i.versions) {
    lines.push(
      `  v${v.versionNo} · ${when(v.validFrom)} · ${v.status}${v.importRunId === null ? ' · ohne Importlauf' : ''} · ${oneLine(v.title, 50)}`,
    )
  }
  return lines.join('\n')
}

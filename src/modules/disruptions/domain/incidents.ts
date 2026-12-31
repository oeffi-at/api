// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * ADR-0047: Vorfälle — mehrere WL-Meldungen eines Ereignisses unter einer
 * öffentlichen Seite.
 *
 * Wiener Linien beschreiben einen akuten Vorfall oft mit mehreren Meldungen,
 * die gleichzeitig laufen: eine gemeinsame Meldung für mehrere Linien
 * („25, 26: Polizeieinsatz“) und je Linie eine Folgemeldung („25:
 * Polizeieinsatz“, „26: Polizeieinsatz“), oder zwei Phasen mit gleichem Titel
 * und verschiedenem Text. Jede Meldung bleibt eine eigene Disruption mit
 * eigener Historie; dieser Plan ordnet sie einem gemeinsamen Vorfall zu.
 *
 * Regel — zwei Meldungen gehören zum selben Vorfall, wenn
 *  1. beide akute Störungen sind (kind `disruption`, kein Haltestellenhinweis,
 *     keine Ersatzhaltestelle, keine News),
 *  2. sie in derselben Minute beginnen,
 *  3. ihr Titel ohne Linienpräfix gleich ist („25, 26: Polizeieinsatz“ und
 *     „25: Polizeieinsatz“ → „Polizeieinsatz“; das Präfix zählt nur, wenn es
 *     genau die eigenen Linien nennt),
 *  4. sich ihre Linien überschneiden.
 * Die Zugehörigkeit ist transitiv: „25, 26“ verbindet „25“ und „26“.
 *
 * Nachtrag 2026-12-04 (Einzelanalyse 6 Monate): Zwei akute Meldungen
 * gehören außerdem zusammen, wenn sie dieselbe WL-Ereignisnummer tragen
 * (`I20261120-0007`, Folgemeldungen `I20261120-0007-F01` …) und höchstens
 * zwölf Stunden auseinander beginnen. Titel, Startminute und Linien müssen
 * dann nicht passen: WL meldet ein Ereignis oft je Linie einzeln ohne
 * gemeinsame Meldung („1/D/71/2: Demonstration“) oder nennt die Ursache
 * erst in der Folgemeldung („U2: Verspätungen“ → „U2: Schadhaftes
 * Fahrzeug“). Im Titelpräfix zählt „Badner Bahn“ (und `LB`) als `WLB`
 * (ADR-0048), „Rufbus N91“ als `N91R`.
 *
 * Ein Vorfall entsteht erst ab zwei Meldungen. Eine einzelne Meldung hat
 * keinen Vorfall; bleibt nur eine übrig (z. B. nach dem Zusammenlegen von
 * Phasen, incident-phase-merge.ts), wird er aufgelöst.
 *
 * Pure function — no DB access — see incidents.test.ts.
 */

import { eventLineSet } from './event-cause.js'

export interface IncidentCandidate {
  id: number
  publicId: string
  kind: string
  isStopNotice: boolean
  startTime: Date | null
  title: string
  lineNames: readonly string[]
  firstSeenAt: Date
  /** The incident this row belongs to today, `null` if none. */
  incidentId: number | null
  /**
   * Every external id the row has (had). Only Wiener-Linien event numbers
   * (`I…-nnnn`, see wlEventNumber) link rows; absent = no such signal.
   */
  externalIds?: readonly string[]
}

export interface PlannedIncident<T extends IncidentCandidate = IncidentCandidate> {
  /** Existing incident to keep (the oldest one among the members), `null` → create one. */
  incidentId: number | null
  /** Slug for a new incident: the member seen first. */
  publicId: string
  /** Title without line prefix, taken from the member first seen last (latest `firstSeenAt`, the newest wording). */
  title: string
  startTime: Date
  /** In the order they were first seen. */
  members: T[]
}

export interface IncidentPlan<T extends IncidentCandidate = IncidentCandidate> {
  incidents: PlannedIncident<T>[]
  /** Rows that belong to an incident today but no longer to any group of two or more. */
  detach: T[]
}

/** "25, 26: Polizeieinsatz" → prefix "25, 26", rest "Polizeieinsatz". */
const LINE_PREFIX = /^\s*([^:]{1,60}?)\s*:\s*(\S.*)$/s

/**
 * How a prefix token names a line, lower-cased, so that it compares with
 * canonicalLineToken: WL titles say "Badner Bahn" where the line is `WLB`
 * (ADR-0048; older rows still carry `LB`), and "Rufbus N91" where the line
 * is `N91R`.
 */
function prefixToken(token: string): string {
  const t = token.trim().toLowerCase()
  if (t === 'badner bahn' || t === 'lb') return 'wlb'
  const rufbus = /^rufbus\s+(\S+)$/.exec(t)
  if (rufbus) return `${rufbus[1]}r`
  return t
}

function canonicalLineToken(line: string): string {
  const t = line.trim().toLowerCase()
  return t === 'lb' ? 'wlb' : t
}

/** WL event number of an external id: `I20261120-0007-F01` → `I20261120-0007`; anything else → null. */
export function wlEventNumber(externalId: string): string | null {
  const match = /^(I\d{8}-\d+)(?:-F\d+)?$/.exec(externalId.trim())
  return match ? match[1]! : null
}

/** Rows sharing an event number but starting further apart are not linked (guards against a reused number). */
const EVENT_NUMBER_WINDOW_MS = 12 * 60 * 60_000

function normalizeSpace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * The title without its line prefix. The prefix must name exactly the
 * row's own lines — "Info: …" or a prefix naming other lines is kept as part
 * of the title.
 */
export function incidentTitle(title: string, lineNames: readonly string[]): string {
  const match = LINE_PREFIX.exec(title)
  if (match) {
    const named = new Set(
      match[1]!
        .split(/\s*(?:,|\bund\b|&|\/)\s*/i)
        .map(prefixToken)
        .filter((token) => token !== ''),
    )
    const own = new Set([...eventLineSet(lineNames)].map(canonicalLineToken))
    if (named.size > 0 && named.size === own.size && [...named].every((t) => own.has(t))) {
      return normalizeSpace(match[2]!)
    }
  }
  return normalizeSpace(title)
}

export function byLineName(a: string, b: string): number {
  return a.localeCompare(b, 'de', { numeric: true })
}

/** "25, 26: Polizeieinsatz" — the WL title format, built from the incident's lines. */
export function incidentFullTitle(title: string, lineNames: readonly string[]): string {
  const lines = [...eventLineSet(lineNames)].sort(byLineName)
  return lines.length === 0 ? title : `${lines.join(', ')}: ${title}`
}

function eligible(c: IncidentCandidate): boolean {
  if (c.kind !== 'disruption' || c.isStopNotice || c.startTime === null) return false
  return eventLineSet(c.lineNames).size > 0
}

function groupKey(c: IncidentCandidate): string {
  const minute = Math.floor(c.startTime!.getTime() / 60_000)
  return JSON.stringify([minute, incidentTitle(c.title, c.lineNames)])
}

function bySeen(a: IncidentCandidate, b: IncidentCandidate): number {
  return a.firstSeenAt.getTime() - b.firstSeenAt.getTime() || a.id - b.id
}

/**
 * Clusters the eligible candidates: rows of one key (start minute + title)
 * connected by shared lines, and rows sharing a WL event number within
 * EVENT_NUMBER_WINDOW_MS. Union–find, so both links are transitive.
 */
function cluster<T extends IncidentCandidate>(rows: readonly T[]): T[][] {
  const parent = rows.map((_, i) => i)
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!
      i = parent[i]!
    }
    return i
  }
  const union = (i: number, j: number) => {
    parent[find(i)] = find(j)
  }

  const byKey = new Map<string, number[]>()
  rows.forEach((row, i) => {
    const key = groupKey(row)
    byKey.set(key, [...(byKey.get(key) ?? []), i])
  })
  const lines = rows.map((r) => eventLineSet(r.lineNames))
  for (const members of byKey.values()) {
    for (let a = 0; a < members.length; a++) {
      for (let b = a + 1; b < members.length; b++) {
        const i = members[a]!
        const j = members[b]!
        if ([...lines[i]!].some((line) => lines[j]!.has(line))) union(i, j)
      }
    }
  }

  const byEvent = new Map<string, number[]>()
  rows.forEach((row, i) => {
    const numbers = new Set(
      (row.externalIds ?? []).map(wlEventNumber).filter((n): n is string => n !== null),
    )
    for (const n of numbers) byEvent.set(n, [...(byEvent.get(n) ?? []), i])
  })
  for (const members of byEvent.values()) {
    for (let a = 0; a < members.length; a++) {
      for (let b = a + 1; b < members.length; b++) {
        const i = members[a]!
        const j = members[b]!
        const gap = Math.abs(rows[i]!.startTime!.getTime() - rows[j]!.startTime!.getTime())
        if (gap <= EVENT_NUMBER_WINDOW_MS) union(i, j)
      }
    }
  }

  const byRoot = new Map<number, T[]>()
  rows.forEach((row, i) => {
    const root = find(i)
    byRoot.set(root, [...(byRoot.get(root) ?? []), row])
  })
  return [...byRoot.values()]
}

export function planIncidents<T extends IncidentCandidate>(
  candidates: readonly T[],
): IncidentPlan<T> {
  const clusters = cluster(candidates.filter(eligible))
    .filter((c) => c.length >= 2)
    .map((c) => [...c].sort(bySeen))
  // Deterministic claim order for existing incident ids.
  clusters.sort((a, b) => bySeen(a[0]!, b[0]!))

  const claimed = new Set<number>()
  const inCluster = new Set<number>()
  const incidents: PlannedIncident<T>[] = []
  for (const members of clusters) {
    const existing = [
      ...new Set(members.map((m) => m.incidentId).filter((id): id is number => id !== null)),
    ]
      .filter((id) => !claimed.has(id))
      .sort((a, b) => a - b)
    const incidentId = existing[0] ?? null
    if (incidentId !== null) claimed.add(incidentId)
    for (const m of members) inCluster.add(m.id)
    const first = members[0]!
    const last = members[members.length - 1]!
    const startTime = new Date(Math.min(...members.map((m) => m.startTime!.getTime())))
    incidents.push({
      incidentId,
      publicId: first.publicId,
      title: incidentTitle(last.title, last.lineNames),
      startTime,
      members,
    })
  }

  const detach = candidates.filter((c) => c.incidentId !== null && !inCluster.has(c.id))
  return { incidents, detach }
}

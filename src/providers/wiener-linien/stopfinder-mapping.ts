// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Übersetzt die Namenssuche des Open-Data-Routings der Wiener Linien
 * (`ogd_routing/XML_STOPFINDER_REQUEST?outputFormat=JSON`, EFA) in
 * `PlaceCandidate` (ADR-0056, T4).
 *
 * Aufgezeichnet 2026-12-20 unter `fixtures/wl_stopfinder_*.json`
 * (`itdOdvAssignedStops` entfernt). Beobachtet:
 *
 * - `points` ist `null` (nichts gefunden), `{ point: {…} }` (genau ein Treffer)
 *   oder eine Liste.
 * - `anyType` `stop`, `street`, `singlehouse` (Adresse); andere Arten kommen mit
 *   `anyObjFilter_sf=14` nicht. Sehenswürdigkeiten (POI) kennt der Server nicht.
 * - `name` hat den Ort vorne („Wien, Mariahilfer Straße  10“), teils mit
 *   doppelten Leerzeichen. `ref.coords` ist `lon,lat`.
 *
 * Fail closed wie die anderen WL-Mapper: passt das Gerüst nicht, `null`.
 * Einzelne Treffer ohne Koordinaten oder unbekannter Art fallen weg.
 */

import { z } from 'zod'

import type { PlaceCandidate, PlaceKind } from '../../modules/journeys/domain/place.js'

const pointSchema = z
  .object({
    name: z.string(),
    anyType: z.string().optional(),
    quality: z.string().optional(),
    ref: z
      .object({
        id: z.string().optional(),
        place: z.string().optional(),
        coords: z.string().optional(),
      })
      .passthrough(),
  })
  .passthrough()

type Point = z.infer<typeof pointSchema>

const responseSchema = z.object({
  stopFinder: z.object({
    points: z.union([z.null(), z.object({ point: pointSchema }), z.array(pointSchema)]),
  }),
})

const KINDS: Record<string, PlaceKind> = {
  stop: 'station',
  street: 'street',
  singlehouse: 'address',
}

function displayName(point: Point, locality: string | null): string {
  const name = point.name.replace(/\s+/g, ' ').trim()
  const prefix = locality ? `${locality}, ` : null
  return prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name
}

function coordinates(raw: string | undefined): { lat: number; lon: number } | null {
  const match = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(raw ?? '')
  if (!match) return null
  return { lon: Number(match[1]), lat: Number(match[2]) }
}

function toCandidate(point: Point): PlaceCandidate | null {
  const kind = KINDS[point.anyType ?? '']
  const coords = coordinates(point.ref.coords)
  if (!kind || !coords) return null
  const locality = point.ref.place?.trim() || null
  const diva = kind === 'station' && /^\d+$/.test(point.ref.id ?? '') ? point.ref.id! : null
  if (kind === 'station' && diva === null) return null
  return { kind, name: displayName(point, locality), locality, diva, ...coords }
}

/** Treffer nach `quality` absteigend; bei Gleichstand in der Reihenfolge der Quelle. */
export function mapStopFinderResponse(raw: unknown): PlaceCandidate[] | null {
  const parsed = responseSchema.safeParse(raw)
  if (!parsed.success) return null
  const { points } = parsed.data.stopFinder
  const list = points === null ? [] : Array.isArray(points) ? points : [points.point]
  return list
    .map((point, index) => ({
      candidate: toCandidate(point),
      quality: Number(point.quality ?? 0) || 0,
      index,
    }))
    .filter(
      (entry): entry is { candidate: PlaceCandidate; quality: number; index: number } =>
        entry.candidate !== null,
    )
    .sort((a, b) => b.quality - a.quality || a.index - b.index)
    .map((entry) => entry.candidate)
}

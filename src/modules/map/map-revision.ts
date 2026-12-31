// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto'

/**
 * Stable content hash over a fetched static-data batch (Phase 5, module 3
 * — see docs/adr/0011-static-data-scope-and-map-endpoint.md) — changes if
 * and only if the source transit network data actually changed,
 * independent of how the resulting GeoJSON gets serialized later (see
 * map-repository.ts).
 *
 * `externalId` (the WFS feed's `OBJECTID`) is deliberately NOT part of
 * `RevisionStopInput`'s shape at all. Three live-verified Nachtraege in
 * ADR-0011 prove it gets reissued on practically every upstream feed
 * reload for the very same physical stop, byte-identical name/coordinates
 * /served lines included — a hash sorted or keyed on it (the original
 * bug, see ADR-0011's Nachtrag 4) changed on every successful import even
 * when the real transit network was unchanged, defeating the whole point
 * of `map_state.revision`/`GET /v1/map`'s ETag as a cache-invalidation
 * signal. Omitting the field from the parameter type turns a future
 * regression that tries to sort/hash by it into a compile error rather
 * than a documentation promise.
 *
 * Each stop's own `lineNames` is sorted before hashing for the same
 * reason: a WFS feature's served-line list is not proven stable in order
 * across reloads either (see ADR-0011 Nachtrag 3's `HLINIEN` note), so an
 * insignificant reordering must not look like a real change.
 * `lineGeometries` are still sorted only by `lineName`, unchanged — there
 * is no live evidence of order instability there (unlike the proven
 * `externalId` case), so widening this fix to cover it would be
 * speculative; deliberately out of scope.
 *
 * Pure, DB-independent function — see map-revision.test.ts.
 */

export interface RevisionStopInput {
  name: string
  shortName: string | null
  lat: number
  lon: number
  lineNames: string[]
}

export interface RevisionLineGeometryInput {
  lineName: string
  path: [number, number][]
}

interface CanonicalStop {
  name: string
  shortName: string | null
  lat: number
  lon: number
  lineNames: string[]
}

/**
 * Field-by-field, deliberately NOT `{ ...stop }`: the real caller
 * (jobs/run-static-data-import.ts) passes `RawStopEntry` objects that
 * still carry `externalId` at runtime even though this parameter's type
 * omits it — a spread would silently copy that extra property through
 * into the object hashed below, quietly reintroducing the exact bug this
 * file exists to fix.
 */
function toCanonicalStop(stop: RevisionStopInput): CanonicalStop {
  return {
    name: stop.name,
    shortName: stop.shortName,
    lat: stop.lat,
    lon: stop.lon,
    lineNames: [...stop.lineNames].sort(),
  }
}

/**
 * Sort key over fields proven stable across reloads only. `lineNames` is
 * included as a secondary discriminator: it narrows, but does not
 * eliminate, the tie window for a genuinely indistinguishable stop
 * cluster (ADR-0011 Nachtrag 3's "Lechnerstraße" example has two of three
 * rows byte-identical in every one of these fields) — see this file's
 * module doc / ADR Nachtrag 4 for that accepted residual case.
 */
function stopSortKey(stop: CanonicalStop): string {
  return `${stop.name} ${stop.shortName ?? ''} ${stop.lat} ${stop.lon} ${stop.lineNames.join(',')}`
}

export function computeMapRevision(
  stops: RevisionStopInput[],
  lineGeometries: RevisionLineGeometryInput[],
): string {
  const stopsCanonical = stops
    .map(toCanonicalStop)
    .sort((a, b) => stopSortKey(a).localeCompare(stopSortKey(b)))
  const linesSorted = [...lineGeometries].sort((a, b) => a.lineName.localeCompare(b.lineName))
  const input = JSON.stringify({ stops: stopsCanonical, lineGeometries: linesSorted })
  return createHash('sha256').update(input).digest('hex').slice(0, 16)
}

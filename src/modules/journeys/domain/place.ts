// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Orte für Start und Ziel einer Verbindungssuche (ADR-0056, T4): Haltestellen,
 * Straßen und Adressen, wie die Namenssuche der Quelle sie findet.
 */

export type PlaceKind = 'station' | 'street' | 'address'

export interface PlaceCandidate {
  kind: PlaceKind
  /** Name ohne vorangestellten Ort („Mariahilfer Straße 10“, „Stephansplatz“). */
  name: string
  /** Gemeinde („Wien“, „Baden bei Wien“), `null` wenn die Quelle keine nennt. */
  locality: string | null
  /** WL-DIVA, nur bei Haltestellen. */
  diva: string | null
  lat: number
  lon: number
}

export type PlaceSearchResult =
  { ok: true; places: PlaceCandidate[] } | { ok: false; reason: 'unavailable' }

export interface PlaceFinder {
  findPlaces(text: string): Promise<PlaceSearchResult>
}

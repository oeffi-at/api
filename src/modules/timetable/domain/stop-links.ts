// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Maps GTFS stops onto the Abfahrtsmonitor directory (ADR-0055).
 *
 * Both feeds use Austrian DHIDs (`at:49:1184:0:10` = Schottentor, platform
 * 10). Inside the VOR area (regions 41 Burgenland, 43 Niederösterreich, 49
 * Wien) the third part is the stop number of the VOR/Wiener-Linien DIVA:
 * `at:49:1184` ↔ DIVA 60201184, `at:43:3121` ↔ 60203121 (Baden
 * Josefsplatz). Measured 2026-12-13: 4,307 of 4,348 Wiener Linien stops and
 * all 50 ÖBB stations in Vienna resolve this way. Outside the VOR area the
 * numbers are a different series and are never computed.
 *
 * First choice is the station's own DHID (`monitor_stations.dhid`, from the
 * MVO station register, ADR-0057): the station is the first three parts of
 * the stop id (`at:46:3040:0:1` and the four-part `at:41:4176:1` both name
 * their station). Only boarding stops (`location_type` 0) are linked, and
 * they carry the DHID themselves, so GTFS parent stations (`Pat:…`) are not
 * needed. The DIVA rule above is the fallback for stations without a DHID.
 *
 * A Wiener Linien stop additionally gets the nearest Abfahrtsmonitor
 * platform of its station that serves one of the stop's lines, within
 * `MAX_PLATFORM_DISTANCE_M`; without one it stays linked to the station
 * only. ÖBB tracks have no Abfahrtsmonitor platform.
 */

export const DIVA_BASE = 60_200_000
const VOR_REGIONS = new Set(['41', '43', '49'])
/** A DHID match further away than this is treated as a numbering collision. */
export const MAX_STATION_DISTANCE_M = 1_500
export const MAX_PLATFORM_DISTANCE_M = 40

export interface LinkStop {
  stopId: string
  lat: number
  lon: number
  /** Line names (canonical) of the trips that stop here. */
  lines: ReadonlySet<string>
}

export interface LinkStation {
  id: number
  diva: number
  /** Station DHID (`at:46:3040`), where the directory has one. */
  dhid?: string | null
  lat: number
  lon: number
}

export interface LinkPlatform {
  id: number
  stationId: number
  lineName: string
  lat: number
  lon: number
}

export interface StopLink {
  stopId: string
  stationId: number
  platformId: number | null
  method: 'dhid' | 'dhid+platform'
  distanceM: number
}

export type UnlinkedReason = 'no_dhid' | 'outside_vor' | 'no_station' | 'too_far'

export interface StopLinkResult {
  links: StopLink[]
  unlinked: Array<{ stopId: string; reason: UnlinkedReason }>
}

/** `at:49:1184:0:10` → `{ region: '49', number: 1184 }`. */
export function parseDhid(stopId: string): { region: string; number: number } | null {
  const match = /^at:(\d{2}):(\d+)(?::|$)/.exec(stopId.trim())
  if (!match) return null
  return { region: match[1]!, number: Number(match[2]) }
}

/**
 * The station DHID of a stop: its first three parts, `at:46:3040:0:1` and
 * `at:41:4176:1` → `at:46:3040` / `at:41:4176`. Parent stations (`Pat:…`)
 * never reach the linking and get `null`.
 */
export function stationDhid(stopId: string): string | null {
  const match = /^at:(\d{2}):(\d+)(?::|$)/.exec(stopId.trim())
  if (!match) return null
  return `at:${match[1]!}:${match[2]!}`
}

export function divaForStop(stopId: string): number | null {
  const dhid = parseDhid(stopId)
  if (!dhid || !VOR_REGIONS.has(dhid.region)) return null
  return DIVA_BASE + dhid.number
}

/** Equirectangular approximation; exact enough for distances below a few km. */
export function distanceMeters(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const rad = Math.PI / 180
  const x = (bLon - aLon) * rad * Math.cos(((aLat + bLat) / 2) * rad)
  const y = (bLat - aLat) * rad
  return Math.sqrt(x * x + y * y) * 6_371_000
}

export function linkStops(
  stops: readonly LinkStop[],
  stations: readonly LinkStation[],
  platforms: readonly LinkPlatform[],
  options: { linkPlatforms: boolean },
): StopLinkResult {
  const stationsByDiva = new Map(stations.map((s) => [s.diva, s]))
  const stationsByDhid = new Map<string, LinkStation>()
  for (const station of stations) {
    if (station.dhid) stationsByDhid.set(station.dhid, station)
  }
  const platformsByStation = new Map<number, LinkPlatform[]>()
  for (const platform of platforms) {
    // Platforms without coordinates (0/0 in the WL CSV) cannot be matched by distance.
    if (platform.lat === 0 && platform.lon === 0) continue
    const list = platformsByStation.get(platform.stationId) ?? []
    list.push(platform)
    platformsByStation.set(platform.stationId, list)
  }

  const result: StopLinkResult = { links: [], unlinked: [] }
  for (const stop of stops) {
    const key = stationDhid(stop.stopId)
    let station = key === null ? undefined : stationsByDhid.get(key)
    if (!station) {
      // Fallback: the DIVA rule of the VOR area.
      if (!parseDhid(stop.stopId)) {
        result.unlinked.push({ stopId: stop.stopId, reason: 'no_dhid' })
        continue
      }
      const diva = divaForStop(stop.stopId)
      if (diva === null) {
        result.unlinked.push({ stopId: stop.stopId, reason: 'outside_vor' })
        continue
      }
      station = stationsByDiva.get(diva)
      if (!station) {
        result.unlinked.push({ stopId: stop.stopId, reason: 'no_station' })
        continue
      }
    }
    const stationDistance = distanceMeters(stop.lat, stop.lon, station.lat, station.lon)
    if (stationDistance > MAX_STATION_DISTANCE_M) {
      result.unlinked.push({ stopId: stop.stopId, reason: 'too_far' })
      continue
    }

    let best: { platform: LinkPlatform; distance: number } | null = null
    if (options.linkPlatforms) {
      for (const platform of platformsByStation.get(station.id) ?? []) {
        if (!stop.lines.has(platform.lineName.trim().toUpperCase())) continue
        const distance = distanceMeters(stop.lat, stop.lon, platform.lat, platform.lon)
        if (distance <= MAX_PLATFORM_DISTANCE_M && (best === null || distance < best.distance)) {
          best = { platform, distance }
        }
      }
    }

    result.links.push(
      best === null
        ? {
            stopId: stop.stopId,
            stationId: station.id,
            platformId: null,
            method: 'dhid',
            distanceM: Math.round(stationDistance),
          }
        : {
            stopId: stop.stopId,
            stationId: station.id,
            platformId: best.platform.id,
            method: 'dhid+platform',
            distanceM: Math.round(best.distance),
          },
    )
  }
  return result
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * What differs between the two GTFS feeds (ADR-0055). The reader and the
 * storage are generic; line names, modes, train numbers and which trips are
 * kept are decided here, per feed.
 */

export type TimetableFeedKey = 'wiener-linien' | 'oebb'

export const TIMETABLE_FEED_KEYS: readonly TimetableFeedKey[] = ['wiener-linien', 'oebb']

export interface ProfileRoute {
  agencyId: string
  shortName: string
  routeType: number
}

export interface ProfileTrip {
  shortName: string | null
}

/** `operators.slug` of a timetable feed, returned as `operator` in the API. */
export type TimetableOperator = 'wiener-linien' | 'oebb'

export interface TimetableFeedProfile {
  key: TimetableFeedKey
  providerId: string
  /** Name in `source_status` messages. */
  label: string
  /**
   * Hosts the feed may be downloaded from, redirects included. Pinned here
   * rather than derived from the configured URL, so a typo or a redirect
   * cannot move the download to another host.
   */
  allowedHosts: readonly string[]
  /** `operators.slug`, returned as `operator` in the API. */
  operator: TimetableOperator
  /**
   * Keep only trips that stop in Vienna (DHID region 49) or at another
   * Abfahrtsmonitor station (Badner Bahn) — ÖBB scope, see ADR-0055.
   */
  onlyRelevantStations: boolean
  lineName(route: ProfileRoute, trip: ProfileTrip): string
  /** `modes.slug` of the line, or null when none fits. */
  mode(route: ProfileRoute, trip: ProfileTrip): string | null
  trainNumber(trip: ProfileTrip): string | null
  /** Destination as shown to passengers. */
  towards(headsign: string): string
  /** ÖBB only: next stops as „über …“ (Abfahrtsmonitor Bahnhof-Stil). */
  showVia: boolean
  /** Wiener Linien only: GTFS platforms map onto Abfahrtsmonitor platforms. */
  linkPlatforms: boolean
}

/**
 * The Badner Bahn is `BB` in the Wiener Linien GTFS feed, `LB` in the OGD
 * CSVs and `WLB` in the real-time monitor; `WLB` is canonical (ADR-0048).
 */
const WL_GTFS_LINE_ALIASES: ReadonlyMap<string, string> = new Map([
  ['BB', 'WLB'],
  ['LB', 'WLB'],
])

const WIENER_LINIEN_AGENCY = '04'
const WIENER_LOKALBAHNEN_AGENCY = '03'

export const WIENER_LINIEN_PROFILE: TimetableFeedProfile = {
  key: 'wiener-linien',
  providerId: 'wiener-linien',
  label: 'Wiener Linien',
  allowedHosts: ['www.wienerlinien.at'],
  operator: 'wiener-linien',
  onlyRelevantStations: false,
  lineName(route) {
    const name = route.shortName.trim()
    return WL_GTFS_LINE_ALIASES.get(name.toUpperCase()) ?? name
  },
  mode(route) {
    const name = route.shortName.trim().toUpperCase()
    if (route.routeType === 1) return 'u_bahn'
    if (route.routeType === 0) {
      return route.agencyId === WIENER_LOKALBAHNEN_AGENCY ? 'badner_bahn' : 'tram'
    }
    if (route.routeType === 3) {
      if (/^N\d+$/.test(name)) return 'nightline'
      if (/^\d{3}[A-Z]?$/.test(name) && route.agencyId === WIENER_LINIEN_AGENCY) {
        return 'regionalbus'
      }
      return 'bus'
    }
    return null
  },
  trainNumber: () => null,
  // The WL feed prefixes destinations in Vienna with the city („Wien Hohe
  // Warte“); the real-time monitor and the signs on the vehicles do not.
  towards: (headsign) => headsign.replace(/^Wien\s+/, '').trim(),
  showVia: false,
  linkPlatforms: true,
}

/** Regional lines carry their number in `route_short_name` (S1, REX7, CJX9, R44). */
const OEBB_NUMBERED_LINE = /^(S|R|REX|CJX)\d+$/

export const OEBB_PROFILE: TimetableFeedProfile = {
  key: 'oebb',
  providerId: 'oebb',
  label: 'ÖBB',
  allowedHosts: ['static.web.oebb.at'],
  operator: 'oebb',
  onlyRelevantStations: true,
  lineName(route, trip) {
    const routeName = route.shortName.trim()
    if (OEBB_NUMBERED_LINE.test(routeName)) return routeName
    // Long-distance routes are internal ids (A11, D16); passengers see the
    // train category of the trip (RJX, NJ, ICE).
    const category = trip.shortName?.trim().split(/\s+/)[0]
    if (category) return category
    return routeName
  },
  mode(route, trip) {
    if (route.routeType === 3) return 'bus'
    const routeName = route.shortName.trim()
    if (/^S\d+$/.test(routeName) || trip.shortName?.trim().startsWith('S ')) return 's_bahn'
    return 'oebb'
  },
  trainNumber(trip) {
    const value = trip.shortName?.trim()
    return value ? value.replace(/\s+/g, ' ') : null
  },
  towards: (headsign) => headsign.trim(),
  showVia: true,
  linkPlatforms: false,
}

export function profileFor(key: TimetableFeedKey): TimetableFeedProfile {
  return key === 'oebb' ? OEBB_PROFILE : WIENER_LINIEN_PROFILE
}

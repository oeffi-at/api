// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * operationId and tag of every /v1 operation (ADR-0054, Phase 4 S5),
 * applied to the generated OpenAPI document (platform/openapi/generate.ts).
 * One table instead of a field in each createRoute() keeps naming
 * consistent; a test fails when a route has no entry here.
 *
 * Tags group the reference by what a client wants to do, not by file.
 */
export const TAGS = [
  {
    name: 'Disruptions',
    description: 'Disruptions of every provider: list, detail, statistics, feeds, confirmations.',
  },
  {
    name: 'Overview',
    description:
      'Bundled answers for the home page and the live context (revision, sources, weather).',
  },
  { name: 'Lines', description: 'Lines, line types, operators and the stop sequence of a line.' },
  {
    name: 'Stations',
    description:
      'Abfahrtsmonitor stations: search, directory, platforms, live departures, disruptions.',
  },
  {
    name: 'Journeys',
    description:
      'Journey planning between stations, addresses and locations (Wiener Linien open-data routing).',
  },
  { name: 'Reference', description: 'Categories, editorial notices, map and media.' },
  { name: 'System', description: 'Health check.' },
] as const

export type TagName = (typeof TAGS)[number]['name']

export const OPERATIONS: Readonly<Record<string, { operationId: string; tag: TagName }>> = {
  'GET /v1/health': { operationId: 'getHealth', tag: 'System' },
  'GET /v1/disruptions': { operationId: 'listDisruptions', tag: 'Disruptions' },
  'GET /v1/disruptions/stats': { operationId: 'getDisruptionStats', tag: 'Disruptions' },
  'GET /v1/disruptions/{id}': { operationId: 'getDisruption', tag: 'Disruptions' },
  'POST /v1/disruptions/{id}/confirmations': {
    operationId: 'confirmDisruption',
    tag: 'Disruptions',
  },
  'GET /v1/feeds/disruptions.rss': { operationId: 'getDisruptionsRss', tag: 'Disruptions' },
  'GET /v1/feeds/disruptions.atom': { operationId: 'getDisruptionsAtom', tag: 'Disruptions' },
  'GET /v1/overview': { operationId: 'getOverview', tag: 'Overview' },
  'GET /v1/context': { operationId: 'getContext', tag: 'Overview' },
  'GET /v1/lines': { operationId: 'listLines', tag: 'Lines' },
  'GET /v1/lines/{line}/route': { operationId: 'getLineRoute', tag: 'Lines' },
  'GET /v1/line-types': { operationId: 'listLineTypes', tag: 'Lines' },
  'GET /v1/operators': { operationId: 'listOperators', tag: 'Lines' },
  'GET /v1/stations': { operationId: 'searchStations', tag: 'Stations' },
  'GET /v1/stations/directory': { operationId: 'listStationDirectory', tag: 'Stations' },
  'GET /v1/stations/{id}': { operationId: 'getStation', tag: 'Stations' },
  'GET /v1/stations/{id}/departures': { operationId: 'listStationDepartures', tag: 'Stations' },
  'GET /v1/stations/{id}/disruptions': { operationId: 'listStationDisruptions', tag: 'Stations' },
  'GET /v1/stations/{id}/timetable': { operationId: 'listStationTimetable', tag: 'Stations' },
  'GET /v1/journeys': { operationId: 'listJourneys', tag: 'Journeys' },
  'GET /v1/places': { operationId: 'searchPlaces', tag: 'Journeys' },
  'GET /v1/categories': { operationId: 'listCategories', tag: 'Reference' },
  'GET /v1/editorial-notices': { operationId: 'listEditorialNotices', tag: 'Reference' },
  'GET /v1/map': { operationId: 'getMap', tag: 'Reference' },
  'GET /v1/media/{file}': { operationId: 'getMedia', tag: 'Reference' },
  // Deprecated aliases (ADR-0054); their operationId is set where they are registered.
  'GET /v1/monitor/stations': { operationId: 'searchStationsLegacy', tag: 'Stations' },
  'GET /v1/monitor/stations/directory': {
    operationId: 'listStationDirectoryLegacy',
    tag: 'Stations',
  },
  'GET /v1/monitor/stations/{id}': { operationId: 'getStationLegacy', tag: 'Stations' },
  'GET /v1/monitor/stations/{id}/departures': {
    operationId: 'listStationDeparturesLegacy',
    tag: 'Stations',
  },
  'GET /v1/monitor/stations/{id}/disruptions': {
    operationId: 'listStationDisruptionsLegacy',
    tag: 'Stations',
  },
  'GET /v1/monitor/lines/{line}/route': { operationId: 'getLineRouteLegacy', tag: 'Lines' },
}

type OpenApiDocument = {
  tags?: unknown
  paths?: Record<string, Record<string, { operationId?: string; tags?: string[] }>>
}

/** Adds tags and operationIds; returns the operations without an entry (empty = complete). */
export function applyOperations(document: OpenApiDocument): string[] {
  const missing: string[] = []
  document.tags = TAGS.map((tag) => ({ ...tag }))
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    for (const [method, operation] of Object.entries(item)) {
      const entry = OPERATIONS[`${method.toUpperCase()} ${path}`]
      if (!entry) {
        missing.push(`${method.toUpperCase()} ${path}`)
        continue
      }
      operation.operationId ??= entry.operationId
      operation.tags = [entry.tag]
    }
  }
  return missing
}

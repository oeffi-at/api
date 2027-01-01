// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Übersetzt Antworten des Open-Data-Routings der Wiener Linien
 * (`ogd_routing/XML_TRIP_REQUEST2?outputFormat=JSON`, eine EFA-Schnittstelle,
 * Server `VOR-OGD02-PR`) in das Modell aus `modules/journeys` (ADR-0056).
 *
 * Aufgezeichnete Antworten vom 2026-12-19 liegen unter
 * `fixtures/wl_routing_trip_*.json` (gekürzt um Linienzüge und Tarifdaten).
 * Beobachtet:
 *
 * - Alle Werte kommen als Strings, auch Zahlen und Flags.
 * - Datum `21.12.2026`, Uhrzeit `08:58`, Wiener Ortszeit ohne Offset.
 * - `rtTime` steht immer da, auch ohne Echtzeit, dann als Kopie der Sollzeit.
 *   Echtzeit gilt deshalb nur, wenn die Teilstrecke `mode.realtime = "1"`
 *   meldet. An allen Testtagen war das nie der Fall.
 * - `mode.type` ist im VOR-Netz nicht die übliche EFA-Nummer (U-Bahn `1`,
 *   S-Bahn `2`, Straßenbahn `4`), Fußwege sind `100`. Das Verkehrsmittel wird
 *   deshalb aus `mode.product` gelesen.
 * - Umstiegswege stehen nicht als eigene Teilstrecke in `legs`, sondern als
 *   `interchange` an der Fahrt davor (mit Dauer in `footpath`). Sie werden als
 *   eigener Fußweg zwischen die beiden Fahrten gesetzt.
 * - `path` an Teilstrecke und `interchange` ist die Strecke als „lon,lat“ mit
 *   Leerzeichen dazwischen. Gehanweisungen stehen in `turnInst`, mit der Ebene
 *   in `niveau` (`-5` Bahnsteig, `0` Straße) und dem Namen der Straße.
 * - Unbekannte Haltestelle: kein `trips`, dafür `origin.message` mit
 *   `code -2000` / `stop invalid`.
 *
 * Wie die anderen WL-Mapper gilt „fail closed“: eine Antwort, deren Gerüst
 * nicht passt, ergibt `null`, nie eine halb gelesene Verbindung.
 */

import { z } from 'zod'
import { viennaWallClockToDate } from '../../platform/time/vienna-date-input.js'
import { formatLocalIso } from '../gtfs/gtfs-time.js'
import type {
  Journey,
  JourneyExit,
  JourneyIntermediateStop,
  JourneyLeg,
  JourneyPathPoint,
  JourneyPlace,
  JourneyStopTime,
  WalkLeg,
} from '../../modules/journeys/domain/journey.js'
import { canonicalWlLineName } from './line-name.js'

/** EFA liefert eine einzelne Fundstelle als Objekt, mehrere als Liste. */
function oneOrMany<T extends z.ZodType>(item: T) {
  return z.preprocess(
    (value) =>
      value === null || value === undefined ? [] : Array.isArray(value) ? value : [value],
    z.array(item),
  )
}

const dateTimeSchema = z.object({
  date: z.string(),
  time: z.string(),
  rtDate: z.string().optional(),
  rtTime: z.string().optional(),
})

const refSchema = z
  .object({
    id: z.string().optional(),
    gid: z.string().optional(),
    coords: z.string().optional(),
    arrDateTime: z.string().optional(),
    depDateTime: z.string().optional(),
    arrDelay: z.string().optional(),
    depDelay: z.string().optional(),
  })
  .passthrough()

const pointSchema = z
  .object({
    name: z.string(),
    nameWO: z.string().optional(),
    usage: z.string().optional(),
    platformName: z.string().optional(),
    dateTime: dateTimeSchema,
    ref: refSchema,
  })
  .passthrough()

const stopSeqSchema = z
  .object({
    name: z.string(),
    nameWO: z.string().optional(),
    platformName: z.string().optional(),
    ref: refSchema,
  })
  .passthrough()

const modeSchema = z
  .object({
    name: z.string(),
    number: z.string().optional(),
    symbol: z.string().optional(),
    product: z.string(),
    type: z.string(),
    destination: z.string().optional(),
    realtime: z.string().optional(),
    diva: z
      .object({
        operator: z.string().optional(),
        network: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough()

/** Schmückendes Beiwerk: Unlesbares zählt als fehlend und verwirft keine Verbindung. */
const pathSchema = z.string().optional().catch(undefined)

const turnSchema = z
  .object({
    name: z.string().catch(''),
    /** Ebene, `0` ist Straßenhöhe. Unlesbar heißt unbekannt, nicht Straße. */
    niveau: z
      .string()
      .regex(/^-?\d+$/)
      .optional()
      .catch(undefined),
    coords: z.string().optional().catch(undefined),
  })
  .passthrough()

const legSchema = z
  .object({
    timeMinute: z.string(),
    points: z.array(pointSchema).length(2),
    mode: modeSchema,
    stopSeq: oneOrMany(stopSeqSchema).optional(),
    /** Fußweg nach dieser Teilstrecke zur nächsten (Umstieg), `type` `100`. */
    interchange: z
      .object({ type: z.string().optional(), path: pathSchema })
      .passthrough()
      .optional(),
    /** Dauer des Umstiegswegs; `position: "AFTER"` gehört zu `interchange`. */
    footpath: oneOrMany(
      z.object({ position: z.string().optional(), duration: z.string().optional() }).passthrough(),
    ).optional(),
    path: pathSchema,
    /** Gehanweisungen, nur an Fußwegen zu Adressen und an Umstiegen. */
    turnInst: oneOrMany(turnSchema).optional().catch(undefined),
  })
  .passthrough()

const tripSchema = z
  .object({
    duration: z.string(),
    interchange: z.string().optional(),
    legs: oneOrMany(legSchema),
  })
  .passthrough()

const messageSchema = z.object({ name: z.string(), value: z.string() })

const endpointSchema = z
  .object({
    input: z.unknown().optional(),
    message: oneOrMany(messageSchema).optional(),
  })
  .passthrough()
  .nullable()
  .optional()

const responseSchema = z
  .object({
    trips: z
      .preprocess(
        // Je nach Server-Version `trips: [...]` oder `trips: { trip: … }`.
        (value) =>
          value !== null && typeof value === 'object' && !Array.isArray(value) && 'trip' in value
            ? (value as { trip: unknown }).trip
            : value,
        oneOrMany(tripSchema),
      )
      .optional(),
    origin: endpointSchema,
    destination: endpointSchema,
  })
  .passthrough()

export type RoutingMappingResult =
  { kind: 'journeys'; journeys: Journey[] } | { kind: 'unknown_place' }

/** EFA-Fehlercodes für „Start oder Ziel unbekannt oder mehrdeutig“. */
const UNKNOWN_PLACE_CODES = new Set(['-2000', '-2001', '-2002', '-8010', '-8011'])

/** Fußweg-Produkt der VOR-EFA. `mode.type` ist dafür `100` (EFA-Standard). */
const WALK_TYPES = new Set(['99', '100'])

interface ModeInfo {
  mode: string | null
  operator: string | null
}

const WIENER_LINIEN_OPERATOR = /wiener linien/i
const OEBB_OPERATOR = /oebb|öbb/i
const WIENER_LOKALBAHNEN_OPERATOR = /lokalbahn/i

/**
 * Verkehrsmittel und Betreiber aus `mode.product`, Linienname und Betreiber.
 * Unbekanntes bleibt null; die Verbindung wird trotzdem gezeigt.
 */
function modeInfo(product: string, line: string, operatorName: string | null): ModeInfo {
  const operator =
    operatorName === null
      ? null
      : WIENER_LINIEN_OPERATOR.test(operatorName)
        ? 'wiener-linien'
        : OEBB_OPERATOR.test(operatorName)
          ? 'oebb'
          : WIENER_LOKALBAHNEN_OPERATOR.test(operatorName)
            ? 'wiener-linien'
            : null
  const p = product.toLowerCase()
  let mode: string | null = null
  if (p === 'u-bahn') mode = 'u_bahn'
  else if (p === 's-bahn') mode = 's_bahn'
  else if (line === 'WLB') mode = 'badner_bahn'
  else if (p.includes('straßenbahn') || p.includes('strassenbahn')) mode = 'tram'
  else if (p.includes('nachtbus') || /^N\d+$/.test(line)) mode = 'nightline'
  else if (p.includes('regionalbus')) mode = 'regionalbus'
  else if (p.includes('bus')) mode = 'bus'
  else if (p.includes('zug') || p.includes('bahn')) mode = operator === 'oebb' ? 'oebb' : null
  return { mode, operator }
}

function emptyToNull(value: string | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

/** `21.12.2026` + `08:58` (Wiener Ortszeit) → ISO mit Offset. */
function toIso(date: string, time: string): string | null {
  const d = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(date)
  const t = /^(\d{1,2}):(\d{2})/.exec(time)
  if (!d || !t) return null
  const instant = viennaWallClockToDate({
    year: Number(d[3]),
    month: Number(d[2]),
    day: Number(d[1]),
    hour: Number(t[1]),
    minute: Number(t[2]),
  })
  return formatLocalIso(instant.getTime())
}

/** `20261221 08:32` (Format in `stopSeq`) → ISO mit Offset. */
function compactToIso(value: string | undefined): string | null {
  const m = /^(\d{4})(\d{2})(\d{2}) (\d{1,2}:\d{2})/.exec(value ?? '')
  if (!m) return null
  return toIso(`${m[3]}.${m[2]}.${m[1]}`, m[4]!)
}

function stopTime(point: z.infer<typeof pointSchema>, realtime: boolean): JourneyStopTime | null {
  const planned = toIso(point.dateTime.date, point.dateTime.time)
  if (planned === null) return null
  let real: string | null = null
  if (realtime && point.dateTime.rtDate && point.dateTime.rtTime) {
    real = toIso(point.dateTime.rtDate, point.dateTime.rtTime)
  }
  return { timePlanned: planned, timeReal: real }
}

function parseCoords(coords: string | undefined): { lat: number | null; lon: number | null } {
  // Mit `coordOutputFormat=WGS84[dd.ddddd]` als „lon,lat“.
  const m = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(coords ?? '')
  if (!m) return { lat: null, lon: null }
  const lon = Number(m[1])
  const lat = Number(m[2])
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return { lat: null, lon: null }
  return { lat, lon }
}

/** Strecke aus `path`; ein einziger unlesbarer Punkt macht sie unbrauchbar. */
function parsePath(path: string | undefined): JourneyPathPoint[] | null {
  const points: JourneyPathPoint[] = []
  for (const pair of (path ?? '').trim().split(/\s+/)) {
    const { lat, lon } = parseCoords(pair)
    if (lat === null || lon === null) return null
    const last = points.at(-1)
    if (last?.[0] !== lon || last[1] !== lat) points.push([lon, lat])
  }
  return points.length >= 2 ? points : null
}

/**
 * Namen in `turnInst`, die keine Straße nennen: „Fußweg“, „Rolltreppe aufwärts
 * zur Ebene -1“, „Opernpassage“, „Einstieg Zug“. Nur ganze Wörter, denn auch
 * Ramperstorffergasse und Treppelweg sind Straßen.
 */
const NOT_A_STREET =
  /^$|^(?:fu(?:ß|ss)weg|einstieg)(?!\p{L})|^\p{L}*(?:treppe|aufzug|rampe)(?!\p{L})|(?:passage|tunnel)(?!\p{L})|zur ebene -?\d/iu

/**
 * Ausgang aus der Haltestelle: der erste Schritt auf Straßenhöhe, mit dem Namen
 * der ersten Straße, bevor der Weg die Straßenhöhe wieder verlässt. Beginnt der
 * Weg schon auf Straßenhöhe, ist eine Unterführung darin kein Ausgang. Fehlt
 * eine Ebene, ist die Abfolge unklar und es gibt keine Angabe.
 */
function exitOf(turns: z.infer<typeof turnSchema>[] | undefined): JourneyExit | null {
  const steps = (turns ?? []).map((step) => ({
    name: step.name.trim(),
    coords: step.coords,
    level: step.niveau === undefined ? null : Number(step.niveau),
  }))
  if (steps.some((step) => step.level === null)) return null
  const surface = steps.findIndex((step) => step.level === 0)
  if (surface < 1) return null
  const below = steps.findIndex((step, index) => index > surface && step.level !== 0)
  const outside = steps.slice(surface, below === -1 ? undefined : below)
  const { lat, lon } = parseCoords(outside[0]?.coords)
  const street = outside.find((step) => !NOT_A_STREET.test(step.name))
  if (lat === null || lon === null || street === undefined) return null
  return { street: street.name, lat, lon }
}

/** Haltestellen-DIVA der WL beginnt mit 60; alles andere (Adressen: `99999997`) ist keine Haltestelle. */
function divaOf(id: string | undefined, gid: string | undefined): string | null {
  if (!gid || !id || !/^\d{8}$/.test(id) || id.startsWith('9999')) return null
  return id
}

function place(
  name: string,
  nameWO: string | undefined,
  platformName: string | undefined,
  ref: z.infer<typeof refSchema>,
): JourneyPlace {
  const { lat, lon } = parseCoords(ref.coords)
  return {
    name: emptyToNull(name) ?? emptyToNull(nameWO) ?? '',
    diva: divaOf(ref.id, ref.gid),
    dhid: emptyToNull(ref.gid),
    lat,
    lon,
    platform: emptyToNull(platformName),
  }
}

function minutes(duration: string): number | null {
  const m = /^(\d+):(\d{2})$/.exec(duration)
  return m ? Number(m[1]) * 60 + Number(m[2]) : null
}

function mapLeg(leg: z.infer<typeof legSchema>): JourneyLeg | null {
  const [depPoint, arrPoint] = leg.points as [
    z.infer<typeof pointSchema>,
    z.infer<typeof pointSchema>,
  ]
  const realtime = leg.mode.realtime === '1'
  const departure = stopTime(depPoint, realtime)
  const arrival = stopTime(arrPoint, realtime)
  if (departure === null || arrival === null) return null
  const from = place(depPoint.name, depPoint.nameWO, depPoint.platformName, depPoint.ref)
  const to = place(arrPoint.name, arrPoint.nameWO, arrPoint.platformName, arrPoint.ref)

  if (WALK_TYPES.has(leg.mode.type)) {
    return {
      kind: 'walk',
      from,
      to,
      departure,
      arrival,
      durationMinutes: Number(leg.timeMinute) || 0,
      path: parsePath(leg.path),
      // Nur aus einer Haltestelle heraus; eine Unterführung am Weg ist kein Ausgang.
      exit: from.diva === null ? null : exitOf(leg.turnInst),
    }
  }

  const rawLine = emptyToNull(leg.mode.number) ?? emptyToNull(leg.mode.symbol)
  if (rawLine === null) return null
  const line = canonicalWlLineName(rawLine)
  const operatorName = emptyToNull(leg.mode.diva?.operator)
  const { mode, operator } = modeInfo(leg.mode.product, line, operatorName)

  // `stopSeq` enthält Ein- und Ausstieg; dazwischen liegen die Zwischenhalte.
  const sequence = leg.stopSeq ?? []
  const intermediateStops: JourneyIntermediateStop[] = sequence.slice(1, -1).map((stop) => {
    const arr = compactToIso(stop.ref.arrDateTime)
    const dep = compactToIso(stop.ref.depDateTime)
    return {
      place: place(stop.name, stop.nameWO, stop.platformName, stop.ref),
      arrival: arr === null ? null : { timePlanned: arr, timeReal: null },
      departure: dep === null ? null : { timePlanned: dep, timeReal: null },
    }
  })

  return {
    kind: 'transit',
    line,
    mode,
    operator,
    operatorName,
    // Wie im Abfahrtsmonitor ohne „Wien “ vor Zielen in Wien.
    towards: emptyToNull(leg.mode.destination?.replace(/^Wien\s+/, '')),
    from,
    to,
    departure,
    arrival,
    intermediateStops,
    path: parsePath(leg.path),
  }
}

function addMinutes(iso: string, minutesToAdd: number): string {
  return formatLocalIso(Date.parse(iso) + minutesToAdd * 60_000)
}

function minutesBetween(fromIso: string, toIso: string): number {
  return Math.max(0, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 60_000))
}

/**
 * Umstiegsweg zwischen zwei Fahrten. EFA liefert ihn nicht als eigene
 * Teilstrecke, sondern als `interchange` (Fußweg) an der Teilstrecke davor,
 * die Dauer in `footpath[position=AFTER].duration`. Ohne Dauer gilt die Zeit
 * bis zur nächsten Abfahrt.
 */
function transferWalk(
  raw: z.infer<typeof legSchema>,
  previous: JourneyLeg,
  next: JourneyLeg,
): WalkLeg | null {
  if (raw.interchange === undefined || !WALK_TYPES.has(raw.interchange.type ?? '')) return null
  if (previous.kind !== 'transit' || next.kind !== 'transit') return null
  const start = previous.arrival.timePlanned
  const nextDeparture = next.departure.timePlanned
  const stated = Number(raw.footpath?.find((f) => f.position === 'AFTER')?.duration)
  const durationMinutes =
    Number.isFinite(stated) && stated >= 0 ? stated : minutesBetween(start, nextDeparture)
  return {
    kind: 'walk',
    from: previous.to,
    to: next.from,
    departure: { timePlanned: start, timeReal: null },
    arrival: { timePlanned: addMinutes(start, durationMinutes), timeReal: null },
    durationMinutes,
    path: parsePath(raw.interchange.path),
    exit: exitOf(raw.turnInst),
  }
}

function mapTrip(trip: z.infer<typeof tripSchema>): Journey | null {
  const mapped: JourneyLeg[] = []
  for (const raw of trip.legs) {
    const leg = mapLeg(raw)
    if (leg === null) return null
    mapped.push(leg)
  }
  const legs: JourneyLeg[] = []
  mapped.forEach((leg, index) => {
    legs.push(leg)
    const next = mapped[index + 1]
    const raw = trip.legs[index]
    if (next && raw) {
      const walk = transferWalk(raw, leg, next)
      if (walk) legs.push(walk)
    }
  })
  const first = legs[0]
  const last = legs[legs.length - 1]
  const durationMinutes = minutes(trip.duration)
  if (!first || !last || durationMinutes === null) return null
  const transitLegs = legs.filter((leg) => leg.kind === 'transit').length
  return {
    departure: first.departure,
    arrival: last.arrival,
    durationMinutes,
    transfers: Math.max(0, transitLegs - 1),
    legs,
  }
}

function hasUnknownPlace(endpoint: z.infer<typeof endpointSchema>): boolean {
  const messages = endpoint?.message ?? []
  return messages.some((m) => m.name === 'code' && UNKNOWN_PLACE_CODES.has(m.value))
}

export function mapRoutingResponse(raw: unknown): RoutingMappingResult | null {
  const parsed = responseSchema.safeParse(raw)
  if (!parsed.success) return null
  const { trips, origin, destination } = parsed.data
  if (hasUnknownPlace(origin) || hasUnknownPlace(destination)) {
    return { kind: 'unknown_place' }
  }
  const journeys: Journey[] = []
  for (const trip of trips ?? []) {
    const journey = mapTrip(trip)
    // Eine einzelne unlesbare Verbindung macht die Antwort unbrauchbar:
    // lieber „nicht verfügbar“ als eine stillschweigend unvollständige Liste.
    if (journey === null) return null
    journeys.push(journey)
  }
  return { kind: 'journeys', journeys }
}

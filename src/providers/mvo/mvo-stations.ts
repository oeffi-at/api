// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The MVO station register (data set 46, `haltestellen.csv`), ADR-0057
 * Task 4c. Format checked on the file of 20.12.2026: UTF-8, comma, quoted
 * `linien_agg`,
 * `hst_x` = longitude, `hst_y` = latitude, `gueltig_bis` a date or empty.
 */

/** Data set id of the station register on the MVO platform. */
export const MVO_STATIONS_DATA_SET_ID = '46'
/** File inside the downloaded ZIP. */
export const MVO_STATIONS_FILE = 'haltestellen.csv'

export interface MvoStation {
  /** DIVA from `hst_diva`; also our station id, like the Wiener Linien rows. */
  diva: number
  /** Austrian DHID, `at:46:3040`. */
  dhid: string
  name: string
  municipality: string
  lat: number
  lon: number
  /** Region part of the DHID, `at:46`. */
  dhidPrefix: string
}

export type MvoStationSkip = 'foreign' | 'retired' | 'no_lines' | 'invalid'

/** Our station ids are `integer`; every Austrian DIVA fits (measured 2026-12-20). */
const MAX_INT32 = 2_147_483_647

/** `at:<region>:<number>`, the form of every Austrian station DHID. */
const AUSTRIAN_DHID = /^(at:\d{2}):\d+$/

function coordinate(value: string | undefined, min: number, max: number): number | null {
  if (value === undefined || value.trim() === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : null
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/** `YYYY-MM-DD` that names a real day (not 2026-02-31). */
function isCalendarDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

/**
 * One row of `haltestellen.csv`, or why it is left out: foreign stations,
 * retired ones (`gueltig_bis` before `today`, a `YYYY-MM-DD` date in Vienna;
 * an end date that cannot be read counts as retired) and stations without
 * any line are not imported; a row that does not fit the format is `invalid`.
 */
export function mapMvoStationRow(
  row: Record<string, string>,
  today: string,
): { ok: true; station: MvoStation } | { ok: false; skip: MvoStationSkip } {
  const dhid = (row.hst_globid ?? '').trim()
  if (!dhid.startsWith('at:')) return { ok: false, skip: 'foreign' }
  const validUntil = (row.gueltig_bis ?? '').trim()
  if (validUntil !== '' && (!isCalendarDate(validUntil) || validUntil < today)) {
    return { ok: false, skip: 'retired' }
  }
  if ((row.linien_agg ?? '').replace(/,/g, '').trim() === '') {
    return { ok: false, skip: 'no_lines' }
  }

  const prefix = AUSTRIAN_DHID.exec(dhid)?.[1]
  const divaText = (row.hst_diva ?? '').trim()
  const diva = /^\d{1,10}$/.test(divaText) ? Number(divaText) : NaN
  const name = (row.hst_name ?? '').trim()
  const municipality = (row.hst_gem_name ?? '').trim()
  // Austria lies within 46–49.1° N and 9.5–17.2° E; a little margin.
  const lat = coordinate(row.hst_y, 46, 49.5)
  const lon = coordinate(row.hst_x, 9, 17.5)
  if (
    prefix === undefined ||
    !Number.isSafeInteger(diva) ||
    diva <= 0 ||
    diva > MAX_INT32 ||
    name === '' ||
    municipality === '' ||
    lat === null ||
    lon === null
  ) {
    return { ok: false, skip: 'invalid' }
  }
  return {
    ok: true,
    station: { diva, dhid, name, municipality, lat, lon, dhidPrefix: prefix },
  }
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { parse } from 'csv-parse/sync'
import { describe, expect, it } from 'vitest'

import { mapMvoStationRow } from './mvo-stations.js'

// Invented rows in the format of data set 46 (no real MVO data in the repository).
const CSV = `FID,hst_id,hst_name,hst_globid,hst_diva,hst_x,hst_y,hst_gem_name,umst_agg_vm,umst_agg_max,gis_agg_vm,linien_agg,hafas_bhfno,geom,gueltig_von,gueltig_bis,monitor_link
haltestellen.1,1,Wien Musterplatz,at:49:9901,60209901,16.3712345,48.2012345,Wien,00001000000000,5,110000,D,490990100,POINT (16.3712345 48.2012345),,,
haltestellen.2,2,Graz Mustergasse,at:46:9902,63209902,15.4312345,47.0712345,Graz,11001011000000,1,111000,"1,3,30",460990200,POINT (15.4312345 47.0712345),,,
haltestellen.3,3,Musterdorf Kirche,at:46:9903,63209903,15.9412345,47.4212345,Musterdorf,00000000000000,15,111000,,460990300,POINT (15.9412345 47.4212345),,2024-01-31,
haltestellen.4,4,Beispielort Gare (|@ISchweiz|@i),ch:99999:99904,53099904,6.2312345,46.2112345,Beispielort,00000010000000,7,101010,"32,33",503990400,POINT (6.2312345 46.2112345),,,
haltestellen.5,5,Musterbach Ort,at:47:99905,60199905,12.1712345,47.5812345,Musterbach,00000000000000,15,111000,,479990500,POINT (12.1712345 47.5812345),,,
haltestellen.6,6,Musterstadt Hauptplatz,at:43:9906,60209906,16.2312345,48.0012345,Musterstadt,00001011000000,5,111000,"301,A,BB",430990600,POINT (16.2312345 48.0012345),,,
`

const rows = parse(CSV, { columns: true }) as Array<Record<string, string>>

const TODAY = '2026-12-21'

describe('mapMvoStationRow (ADR-0057, Task 4c)', () => {
  it('takes DIVA, DHID, name, municipality and longitude/latitude the right way round', () => {
    expect(mapMvoStationRow(rows[1]!, TODAY)).toEqual({
      ok: true,
      station: {
        diva: 63209902,
        dhid: 'at:46:9902',
        name: 'Graz Mustergasse',
        municipality: 'Graz',
        lat: 47.0712345,
        lon: 15.4312345,
        dhidPrefix: 'at:46',
      },
    })
    expect(mapMvoStationRow(rows[5]!, TODAY)).toMatchObject({
      ok: true,
      station: { diva: 60209906, municipality: 'Musterstadt', dhidPrefix: 'at:43' },
    })
    expect(mapMvoStationRow(rows[0]!, TODAY)).toMatchObject({
      ok: true,
      station: { diva: 60209901, dhidPrefix: 'at:49' },
    })
  })

  it('leaves out retired, foreign and line-less stations', () => {
    expect(mapMvoStationRow(rows[2]!, TODAY)).toEqual({ ok: false, skip: 'retired' })
    expect(mapMvoStationRow(rows[3]!, TODAY)).toEqual({ ok: false, skip: 'foreign' })
    expect(mapMvoStationRow(rows[4]!, TODAY)).toEqual({ ok: false, skip: 'no_lines' })
  })

  it('keeps a station whose end date is today or later, and drops an unreadable one', () => {
    const graz = rows[1]!
    for (const until of ['2026-12-21', '2027-06-30']) {
      expect(mapMvoStationRow({ ...graz, gueltig_bis: until }, TODAY)).toMatchObject({ ok: true })
    }
    expect(mapMvoStationRow({ ...graz, gueltig_bis: '2026-12-20' }, TODAY)).toEqual({
      ok: false,
      skip: 'retired',
    })
    for (const unreadable of ['31.12.2027', '2027-02-31', '2027-99-99']) {
      expect(mapMvoStationRow({ ...graz, gueltig_bis: unreadable }, TODAY)).toEqual({
        ok: false,
        skip: 'retired',
      })
    }
  })

  it('rejects rows that do not fit the format', () => {
    const graz = rows[1]!
    expect(mapMvoStationRow({ ...graz, hst_diva: '' }, TODAY)).toEqual({
      ok: false,
      skip: 'invalid',
    })
    expect(mapMvoStationRow({ ...graz, hst_diva: '6725106611' }, TODAY)).toEqual({
      ok: false,
      skip: 'invalid',
    })
    // Swapped coordinates land outside Austria.
    expect(mapMvoStationRow({ ...graz, hst_x: graz.hst_y!, hst_y: graz.hst_x! }, TODAY)).toEqual({
      ok: false,
      skip: 'invalid',
    })
    expect(mapMvoStationRow({ ...graz, hst_globid: 'at:46:9902:0:1' }, TODAY)).toEqual({
      ok: false,
      skip: 'invalid',
    })
  })
})

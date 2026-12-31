// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { posix } from 'node:path'
import type { Readable } from 'node:stream'

import { parse } from 'csv-parse'
import yauzl from 'yauzl'

/**
 * Streaming access to the CSV files inside a GTFS ZIP archive (ADR-0055).
 * The Wiener Linien feed unpacks to 904 MB (`stop_times.txt` alone 780 MB),
 * so nothing is extracted to disk or buffered whole: each file is inflated
 * and parsed row by row. Entries are matched by base name because the ÖBB
 * archive nests its files in a folder (`GTFS_Fahrplan_2026/agency.txt`).
 */

export type GtfsRow = Record<string, string>

export interface GtfsArchive {
  has(fileName: string): boolean
  rows(fileName: string): AsyncIterable<GtfsRow>
  close(): void
}

function openZip(path: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(path, { lazyEntries: true, autoClose: false }, (err, zip) => {
      if (err) reject(err)
      else resolve(zip)
    })
  })
}

function listEntries(zip: yauzl.ZipFile): Promise<Map<string, yauzl.Entry>> {
  return new Promise((resolve, reject) => {
    const entries = new Map<string, yauzl.Entry>()
    zip.on('entry', (entry: yauzl.Entry) => {
      if (!entry.fileName.endsWith('/')) {
        const base = posix.basename(entry.fileName).toLowerCase()
        if (!entries.has(base)) entries.set(base, entry)
      }
      zip.readEntry()
    })
    zip.once('end', () => resolve(entries))
    zip.once('error', reject)
    zip.readEntry()
  })
}

function openEntry(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<Readable> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (err, stream) => {
      if (err) reject(err)
      else resolve(stream)
    })
  })
}

export async function openGtfsArchive(path: string): Promise<GtfsArchive> {
  const zip = await openZip(path)
  let entries: Map<string, yauzl.Entry>
  try {
    entries = await listEntries(zip)
  } catch (err) {
    zip.close()
    throw err
  }

  return {
    has: (fileName) => entries.has(fileName.toLowerCase()),
    rows: async function* (fileName) {
      const entry = entries.get(fileName.toLowerCase())
      if (!entry) {
        throw new Error(`GTFS-Datei fehlt im Archiv: ${fileName}`)
      }
      const stream = await openEntry(zip, entry)
      const parser = stream.pipe(
        parse({
          columns: (header: string[]) => header.map((column) => column.trim()),
          bom: true,
          skip_empty_lines: true,
          relax_column_count_less: true,
        }),
      )
      try {
        for await (const row of parser as AsyncIterable<GtfsRow>) {
          yield row
        }
      } finally {
        stream.destroy()
      }
    },
    close: () => zip.close(),
  }
}

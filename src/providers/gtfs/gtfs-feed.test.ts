// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { readGtfsFeed } from './gtfs-feed.js'
import { openGtfsArchive } from './gtfs-zip.js'

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))

async function read(name: string, keepTrip?: (stopIds: readonly string[]) => boolean) {
  const archive = await openGtfsArchive(fixture(name))
  try {
    return await readGtfsFeed(archive, { keepTrip })
  } finally {
    archive.close()
  }
}

describe('readGtfsFeed', () => {
  it('reads a nested archive and folds trips with equal stops and gaps into one pattern', async () => {
    const feed = await read('mini-gtfs.zip')

    expect(feed.stats).toEqual({ stopTimesRead: 14, tripsRead: 5, tripsKept: 5, invalid: 0 })
    // t1, t2 and t4 (08:00, 08:10, 25:08) share one timed pattern.
    expect(feed.patterns).toHaveLength(3)
    const byId = new Map(feed.trips.map((t) => [t.tripId, t]))
    expect(byId.get('t1')!.patternId).toBe(byId.get('t2')!.patternId)
    expect(byId.get('t4')!.patternId).toBe(byId.get('t1')!.patternId)
    expect(byId.get('t4')!.startSeconds).toBe(25 * 3600 + 8 * 60)
    expect(feed.patterns[0]!.stops.map((s) => s.departureOffset)).toEqual([0, 120, 300])
  })

  it('orders stops by stop_sequence even when the file does not', async () => {
    const feed = await read('mini-gtfs.zip')
    const t3 = feed.trips.find((t) => t.tripId === 't3')!
    const pattern = feed.patterns.find((p) => p.id === t3.patternId)!

    expect(t3.startSeconds).toBe(23 * 3600 + 55 * 60)
    expect(pattern.stops.map((s) => s.stopId)).toEqual([
      'at:49:2000:0:1',
      'at:49:1184:0:10',
      'at:49:1000:0:1',
    ])
  })

  it('keeps only trips accepted by keepTrip, and only their stops, routes and services', async () => {
    const feed = await read('mini-gtfs.zip', (stopIds) =>
      stopIds.some((id) => id.startsWith('at:43:')),
    )

    expect(feed.trips.map((t) => t.tripId)).toEqual(['t5'])
    expect(feed.routes.map((r) => r.routeId)).toEqual(['r-bb'])
    expect(feed.services.map((s) => s.serviceId)).toEqual(['SU'])
    expect(feed.stops.map((s) => s.stopId).sort()).toEqual(['at:43:3121:0:1', 'at:49:2000:0:1'])
  })
})

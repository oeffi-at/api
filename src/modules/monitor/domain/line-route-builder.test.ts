// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { buildLineRoute } from './line-route-builder.js'
import type { LineRoutePlatformRow } from './line-route-builder.js'

function row(
  overrides: Partial<LineRoutePlatformRow> & { platformId: number },
): LineRoutePlatformRow {
  return {
    stationId: overrides.platformId,
    stationName: `Station ${overrides.platformId}`,
    municipality: 'Wien',
    lat: 48.2,
    lon: 16.3,
    rbl: 1000 + overrides.platformId,
    direction: 'H',
    sortOrder: overrides.platformId,
    wlLineId: 1,
    platformLabel: null,
    ...overrides,
  }
}

describe('buildLineRoute', () => {
  it('builds a simple, single-variant, strictly ordered route (U4-like)', () => {
    const rows = [
      row({ platformId: 1, stationId: 10, stationName: 'Hütteldorf', sortOrder: 1 }),
      row({ platformId: 2, stationId: 11, stationName: 'Ober St. Veit', sortOrder: 2 }),
      row({ platformId: 3, stationId: 12, stationName: 'Heiligenstadt', sortOrder: 5 }),
    ]

    const { directions } = buildLineRoute(rows)
    expect(directions).toHaveLength(1)
    expect(directions[0]!.code).toBe('H')
    expect(directions[0]!.from).toBe('Hütteldorf')
    expect(directions[0]!.to).toBe('Heiligenstadt')
    expect(directions[0]!.label).toBe('Hütteldorf → Heiligenstadt')

    const variant = directions[0]!.variants[0]!
    expect(variant.ambiguous).toBe(false)
    expect(variant.stops.map((s) => ({ order: s.order, name: s.name }))).toEqual([
      { order: 1, name: 'Hütteldorf' },
      { order: 2, name: 'Ober St. Veit' },
      { order: 3, name: 'Heiligenstadt' },
    ])
  })

  it('merges adjacent platforms of the same station into one stop', () => {
    const rows = [
      row({
        platformId: 1,
        stationId: 10,
        stationName: 'Hütteldorf',
        sortOrder: 1,
        rbl: 111,
        platformLabel: '1',
      }),
      row({
        platformId: 2,
        stationId: 10,
        stationName: 'Hütteldorf',
        sortOrder: 1,
        rbl: 112,
        platformLabel: '2',
      }),
      row({ platformId: 3, stationId: 11, stationName: 'Ober St. Veit', sortOrder: 2 }),
    ]

    const { directions } = buildLineRoute(rows)
    const stops = directions[0]!.variants[0]!.stops
    expect(stops).toHaveLength(2)
    expect(stops[0]).toMatchObject({
      name: 'Hütteldorf',
      order: 1,
      rbls: [111, 112],
      platformLabels: ['1', '2'],
    })
  })

  it('does not merge two visits of the same station that land adjacent in sorted order but have different sort_order (an intervening platform was filtered out)', () => {
    const rows = [
      row({ platformId: 1, stationId: 10, stationName: 'Ring', sortOrder: 5 }),
      row({ platformId: 2, stationId: 10, stationName: 'Ring', sortOrder: 9, rbl: 999 }),
    ]

    const { directions } = buildLineRoute(rows)
    const stops = directions[0]!.variants[0]!.stops
    expect(stops).toHaveLength(2)
    expect(stops.map((s) => s.name)).toEqual(['Ring', 'Ring'])
    expect(stops[0]!.rbls).not.toEqual(stops[1]!.rbls)
  })

  it('does not merge a loop line revisiting the same station at a later, non-adjacent position', () => {
    const rows = [
      row({ platformId: 1, stationId: 10, stationName: 'Ring', sortOrder: 1 }),
      row({ platformId: 2, stationId: 11, stationName: 'Zwischenstop', sortOrder: 2 }),
      row({ platformId: 3, stationId: 10, stationName: 'Ring', sortOrder: 3, rbl: 999 }),
    ]

    const { directions } = buildLineRoute(rows)
    const stops = directions[0]!.variants[0]!.stops
    expect(stops).toHaveLength(3)
    expect(stops.map((s) => s.name)).toEqual(['Ring', 'Zwischenstop', 'Ring'])
    expect(stops[0]!.rbls).not.toEqual(stops[2]!.rbls)
  })

  it('groups two real route variants sharing one line name by wl_line_id (41A/Rufbus-like)', () => {
    const rows = [
      row({ platformId: 1, stationId: 10, stationName: 'A', sortOrder: 1, wlLineId: 100 }),
      row({ platformId: 2, stationId: 11, stationName: 'B', sortOrder: 2, wlLineId: 100 }),
      row({ platformId: 3, stationId: 10, stationName: 'A', sortOrder: 1, wlLineId: 200 }),
      row({ platformId: 4, stationId: 20, stationName: 'C', sortOrder: 2, wlLineId: 200 }),
    ]

    const { directions } = buildLineRoute(rows)
    expect(directions).toHaveLength(1)
    const variants = directions[0]!.variants
    expect(variants).toHaveLength(2)
    expect(variants.map((v) => v.id).sort()).toEqual(['100', '200'])

    const variant100 = variants.find((v) => v.id === '100')!
    expect(variant100.stops.map((s) => s.name)).toEqual(['A', 'B'])
    const variant200 = variants.find((v) => v.id === '200')!
    expect(variant200.stops.map((s) => s.name)).toEqual(['A', 'C'])
  })

  it('keeps multiple PatternIDs for one line and direction as independent variants', () => {
    const { directions } = buildLineRoute([
      row({ platformId: 1, stationId: 10, stationName: 'A', sortOrder: 1, patternId: '7' }),
      row({ platformId: 2, stationId: 11, stationName: 'B', sortOrder: 2, patternId: '7' }),
      row({ platformId: 3, stationId: 10, stationName: 'A', sortOrder: 1, patternId: '8' }),
      row({ platformId: 4, stationId: 20, stationName: 'C', sortOrder: 2, patternId: '8' }),
    ])

    expect(directions[0]!.variants.map((variant) => variant.id).sort()).toEqual(['1:7', '1:8'])
    expect(directions[0]!.variants.every((variant) => !variant.ambiguous)).toBe(true)
  })

  it('flags a variant ambiguous instead of guessing when two different stations collide on the same sort_order', () => {
    const rows = [
      row({ platformId: 1, stationId: 10, stationName: 'A', sortOrder: 1 }),
      row({ platformId: 2, stationId: 11, stationName: 'B', sortOrder: 1 }),
    ]

    const { directions } = buildLineRoute(rows)
    const variant = directions[0]!.variants[0]!
    expect(variant.ambiguous).toBe(true)
    expect(variant.stops).toEqual([])
  })

  it('groups rows with a null wl_line_id (not yet backfilled) into a single fallback variant', () => {
    const rows = [
      row({ platformId: 1, stationId: 10, stationName: 'A', sortOrder: 1, wlLineId: null }),
      row({ platformId: 2, stationId: 11, stationName: 'B', sortOrder: 2, wlLineId: null }),
    ]

    const { directions } = buildLineRoute(rows)
    expect(directions[0]!.variants).toHaveLength(1)
    expect(directions[0]!.variants[0]!.id).toBe('unknown')
  })

  it('keeps directions independent of each other', () => {
    const rows = [
      row({ platformId: 1, stationId: 10, stationName: 'A', direction: 'H', sortOrder: 1 }),
      row({ platformId: 2, stationId: 11, stationName: 'B', direction: 'H', sortOrder: 2 }),
      row({ platformId: 3, stationId: 11, stationName: 'B', direction: 'R', sortOrder: 1 }),
      row({ platformId: 4, stationId: 10, stationName: 'A', direction: 'R', sortOrder: 2 }),
    ]

    const { directions } = buildLineRoute(rows)
    expect(directions.map((d) => d.code).sort()).toEqual(['H', 'R'])
  })
})

describe('duplicate patterns without direction (U2 source regression)', () => {
  function pattern(direction: string, patternId: string, stationIds: number[], offset = 0) {
    return stationIds.map((stationId, index) =>
      row({
        platformId: offset + index + 1,
        stationId,
        rbl: 1000 + stationId,
        direction,
        patternId,
        sortOrder: offset + index,
      }),
    )
  }

  it('keeps two directions instead of adding both again as variants of a third direction', () => {
    const route = buildLineRoute([
      ...pattern('1', '1', [10, 20, 30, 40]),
      ...pattern('2', '2', [40, 30, 20, 10]),
      // Same source pattern and stops, shifted numbering and swapped middle
      // positions, as observed for U2 Donaumarina/Donaustadtbrücke.
      ...pattern('', '1', [10, 30, 20, 40], 100),
      ...pattern('', '2', [40, 20, 30, 10], 200),
    ])
    expect(route.directions.map((d) => d.code)).toEqual(['1', '2'])
    expect(route.directions.map((d) => d.variants.length)).toEqual([1, 1])
    expect(route.directions[0]!.variants[0]!.stops.map((s) => s.stationId)).toEqual([
      10, 20, 30, 40,
    ])
    expect(route.unassignedVariants).toEqual([])
  })

  it('preserves patterns only available without a direction as a visible fallback direction', () => {
    const route = buildLineRoute(pattern('', '1', [10, 20]))
    expect(route.directions).toHaveLength(1)
    expect(route.directions[0]).toMatchObject({ code: '', directed: false })
    expect(route.directions[0]!.variants[0]!.stops).toHaveLength(2)
    expect(route.unassignedVariants).toEqual([])
  })

  it('does not hide a distinct pattern with the same stop sequence — it is unassigned, not a direction', () => {
    const route = buildLineRoute([...pattern('1', '1', [10, 20]), ...pattern('', '2', [10, 20])])
    expect(route.directions.map((d) => d.code)).toEqual(['1'])
    expect(route.unassignedVariants).toHaveLength(1)
    expect(route.unassignedVariants[0]!.sourcePatternIds).toEqual(['2'])
  })

  it('does not match patterns belonging to different source lines', () => {
    const route = buildLineRoute([
      ...pattern('1', '1', [10, 20]),
      ...pattern('', '1', [10, 20]).map((r) => ({ ...r, wlLineId: 2 })),
    ])
    expect(route.directions).toHaveLength(1)
    expect(route.unassignedVariants).toHaveLength(1)
  })

  it('preserves unknown rows with extra stops, revisits or different boarding points', () => {
    for (const ids of [[10, 20, 30], [10, 20, 10], [10]]) {
      const route = buildLineRoute([...pattern('1', '1', [10, 20]), ...pattern('', '1', ids)])
      expect(route.directions).toHaveLength(1)
      expect(route.unassignedVariants).toHaveLength(1)
    }
    const route = buildLineRoute([
      ...pattern('1', '1', [10, 20]),
      ...pattern('', '1', [10, 20]).map((r) => ({ ...r, rbl: r.rbl + 100 })),
    ])
    expect(route.unassignedVariants).toHaveLength(1)
  })

  it('distinguishes one multi-platform visit from repeated visits to the same station', () => {
    const directed = pattern('1', '1', [10, 10]).map((r) => ({ ...r, sortOrder: 1 }))
    const directionless = pattern('', '1', [10, 10], 100)

    const route = buildLineRoute([...directed, ...directionless])

    expect(route.directions.find((d) => d.code === '1')!.variants[0]!.stops).toHaveLength(1)
    expect(route.unassignedVariants[0]!.stops).toHaveLength(2)
  })

  it('does not prefer a directed pattern whose stop order is ambiguous', () => {
    const route = buildLineRoute([
      ...pattern('1', '1', [10, 20]).map((r) => ({ ...r, sortOrder: 1 })),
      ...pattern('', '1', [10, 20]),
    ])
    expect(route.directions[0]!.variants[0]!.ambiguous).toBe(true)
    expect(route.unassignedVariants[0]!.ambiguous).toBe(false)
  })
})

describe('variant consolidation and classification (ADR-0038)', () => {
  function pattern(direction: string, patternId: string, stationIds: number[], offset = 0) {
    return stationIds.map((stationId, index) =>
      row({
        platformId: offset + index + 1,
        stationId,
        stationName: `S${stationId}`,
        rbl: 1000 + stationId + offset,
        direction,
        patternId,
        sortOrder: index,
      }),
    )
  }

  it('orders directions by code, independent of the row order the database delivers', () => {
    const rows = [
      ...pattern('1', '1', [10, 20, 30, 40], 0),
      ...pattern('2', '2', [40, 30, 20, 10], 100),
    ]
    const reversed = [...rows].reverse()
    expect(buildLineRoute(reversed).directions.map((d) => d.code)).toEqual(['1', '2'])
    expect(buildLineRoute(reversed)).toEqual(buildLineRoute(rows))
  })

  it('orders numeric direction codes numerically, other codes after them', () => {
    const route = buildLineRoute([
      ...pattern('H', '5', [10, 20], 300),
      ...pattern('10', '4', [10, 20], 200),
      ...pattern('2', '3', [20, 10], 100),
      ...pattern('1', '1', [10, 20], 0),
    ])
    expect(route.directions.map((d) => d.code)).toEqual(['1', '2', '10', 'H'])
  })

  it('shows exact duplicates once, keeping every source PatternID and uniting the platforms', () => {
    const route = buildLineRoute([
      ...pattern('1', '176', [10, 20, 30], 500),
      ...pattern('1', '108', [10, 20, 30], 0),
    ])
    const variants = route.directions[0]!.variants
    expect(variants).toHaveLength(1)
    expect(variants[0]!.id).toBe('1:108')
    expect(variants[0]!.sourcePatternIds).toEqual(['108', '176'])
    expect(variants[0]!.stops[0]!.rbls).toEqual([1010, 1510])
  })

  it('never merges by PatternID alone, and keeps repeated visits apart', () => {
    const route = buildLineRoute([
      ...pattern('1', '1', [10, 20, 10], 0),
      ...pattern('1', '2', [10, 20], 100),
    ])
    const variants = route.directions[0]!.variants
    expect(variants).toHaveLength(2)
    expect(variants[0]!.stops.map((s) => s.stationId)).toEqual([10, 20, 10])
  })

  it('picks the lowest PatternID as primary and classifies the rest from the stop sequence only', () => {
    const route = buildLineRoute([
      ...pattern('1', '1', [10, 20, 30, 40, 50]),
      ...pattern('1', '3', [20, 30, 40], 100), // part of the primary
      ...pattern('1', '5', [30, 40, 60, 70], 200), // leaves it
      ...pattern('1', '7', [90, 91], 300), // shares nothing
      ...pattern('1', '9', [10, 20, 30, 40, 50, 60, 70, 80], 400), // longer, still not primary
      ...pattern('2', '2', [50, 40, 30, 20, 10], 600),
    ])
    const [first, second] = route.directions
    expect(first!.primaryBasis).toBe('lowest_pattern_id_mirrored')
    expect(second!.primaryBasis).toBe('lowest_pattern_id_mirrored')
    expect(first!.variants.map((v) => [v.id, v.relation, v.isPrimary])).toEqual([
      ['1:1', 'primary', true],
      ['1:3', 'short', false],
      ['1:9', 'branch', false],
      ['1:5', 'branch', false],
      ['1:7', 'other', false],
    ])
    expect(first!.variants.filter((v) => v.isPrimary)).toHaveLength(1)
    expect(first!.label).toBe('S10 → S50')
    expect(first!.variants[1]!).toMatchObject({ from: 'S20', to: 'S40', label: 'S20 → S40' })
  })

  it('reports an unmirrored primary pair without choosing differently', () => {
    const route = buildLineRoute([
      ...pattern('1', '1', [10, 20, 30]),
      ...pattern('1', '4', [30, 20, 10], 100),
      ...pattern('2', '2', [70, 80, 90], 200),
    ])
    expect(route.directions.map((d) => d.primaryBasis)).toEqual([
      'lowest_pattern_id_unmirrored',
      'lowest_pattern_id_unmirrored',
    ])
    expect(route.directions[0]!.variants[0]!.id).toBe('1:1')
  })

  it('falls back to the longest variant for legacy rows without a PatternID', () => {
    const route = buildLineRoute([
      row({ platformId: 1, stationId: 10, sortOrder: 1 }),
      row({ platformId: 2, stationId: 20, sortOrder: 2 }),
    ])
    expect(route.directions[0]!.primaryBasis).toBe('longest_variant_fallback')
    expect(route.directions[0]!.variants[0]!.isPrimary).toBe(true)
  })

  it('never makes an ambiguous or one-stop variant the primary', () => {
    const route = buildLineRoute([
      ...pattern('1', '1', [10]),
      ...pattern('1', '2', [10, 20]).map((r) => ({ ...r, sortOrder: 1 })),
      ...pattern('1', '3', [10, 20, 30], 100),
    ])
    const variants = route.directions[0]!.variants
    expect(variants.find((v) => v.isPrimary)!.id).toBe('1:3')
    expect(variants.find((v) => v.id === '1:1')!.relation).toBe('other')
    expect(variants.find((v) => v.id === '1:2')!.relation).toBe('other')
  })
})

describe('real Wiener Linien data (fixtures from 2026-09-27, ADR-0038)', () => {
  const fixtureDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures')

  function loadFixture(name: string, wlLineId: number): LineRoutePlatformRow[] {
    const [, ...lines] = readFileSync(path.join(fixtureDir, name), 'utf8').trim().split('\n')
    return lines.map((line, index) => {
      const [patternId, direction, stopSeq, rbl, diva, stationName] = line.split(';')
      return {
        platformId: index + 1,
        stationId: Number(diva),
        stationName: stationName!,
        municipality: 'Wien',
        lat: 48.2,
        lon: 16.3,
        rbl: Number(rbl),
        direction: direction!,
        sortOrder: Number(stopSeq),
        wlLineId,
        patternId: patternId!,
        platformLabel: null,
      }
    })
  }

  function primaries(route: ReturnType<typeof buildLineRoute>) {
    return route.directions.map((d) => [d.code, d.from, d.to, d.primaryBasis])
  }

  it('U3: two passenger directions, no "Ottakring → Ottakring", the one-stop pattern is unassigned', () => {
    const route = buildLineRoute(loadFixture('wl-route-u3.csv', 303))
    expect(primaries(route)).toEqual([
      ['1', 'Ottakring', 'Simmering', 'lowest_pattern_id_mirrored'],
      ['2', 'Simmering', 'Ottakring', 'lowest_pattern_id_mirrored'],
    ])
    expect(route.directions.every((d) => d.directed && d.from !== d.to)).toBe(true)
    expect(route.unassignedVariants).toHaveLength(1)
    expect(route.unassignedVariants[0]).toMatchObject({
      sourcePatternIds: ['3'],
      relation: 'other',
      isPrimary: false,
    })
    expect(route.unassignedVariants[0]!.stops).toHaveLength(1)
  })

  it('25: one clear primary per direction, duplicates merged, short workings and branches kept', () => {
    const rows = loadFixture('wl-route-25.csv', 125)
    const route = buildLineRoute(rows)
    expect(primaries(route)).toEqual([
      ['1', 'Aspern, Oberdorfstraße', 'Floridsdorf', 'lowest_pattern_id_mirrored'],
      ['2', 'Floridsdorf', 'Aspern, Oberdorfstraße', 'lowest_pattern_id_mirrored'],
    ])
    for (const direction of route.directions) {
      expect(direction.variants.filter((v) => v.isPrimary)).toHaveLength(1)
      expect(direction.variants[0]!.isPrimary).toBe(true)
    }
    const all = route.directions.flatMap((d) => d.variants)
    // 209 starts at a stop the import cannot resolve (dropped there, as in
    // production) — what remains is exactly Kagran → Floridsdorf like 108/176.
    expect(all.find((v) => v.sourcePatternIds.includes('176'))!.sourcePatternIds).toEqual([
      '108',
      '176',
      '209',
    ])
    expect(all.some((v) => v.relation === 'short')).toBe(true)
    expect(all.some((v) => v.relation === 'branch')).toBe(true)
    const patternCount = new Set(rows.map((r) => `${r.direction}:${r.patternId}`)).size
    expect(all.length).toBeLessThan(patternCount)
    expect(all.flatMap((v) => v.sourcePatternIds)).toHaveLength(patternCount)
  })

  it('18: many patterns, one primary per direction, loops and repeated visits intact', () => {
    const rows = loadFixture('wl-route-18.csv', 118)
    const route = buildLineRoute(rows)
    expect(primaries(route)).toEqual([
      ['1', 'Burggasse-Stadthalle', 'Stadion U, Handelskai', 'lowest_pattern_id_mirrored'],
      ['2', 'Stadion U, Handelskai', 'Burggasse-Stadthalle', 'lowest_pattern_id_mirrored'],
    ])
    for (const direction of route.directions) {
      expect(direction.variants.filter((v) => v.isPrimary)).toHaveLength(1)
    }
    const all = route.directions.flatMap((d) => d.variants)
    const merged = all.filter((v) => v.sourcePatternIds.length > 1)
    expect(merged.map((v) => v.sourcePatternIds)).toContainEqual(['3', '28', '34'])
    expect(merged.map((v) => v.sourcePatternIds)).toContainEqual(['42', '62', '63'])
    const patternCount = new Set(rows.map((r) => `${r.direction}:${r.patternId}`)).size
    expect(all.flatMap((v) => v.sourcePatternIds)).toHaveLength(patternCount)
    // Loop patterns that start and end at the same station keep both visits.
    const loop = all.find((v) => v.sourcePatternIds.includes('901') && v.id.endsWith(':901'))!
    expect(loop.stops[0]!.stationId).toBe(loop.stops.at(-1)!.stationId)
    expect(loop.stops.length).toBeGreaterThanOrEqual(2)
  })
})

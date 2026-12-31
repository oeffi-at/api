// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { mapToDisruptionSpec } from './map-disruption.js'
import type { MapDisruptionMember } from './map-disruption.js'
import type { VersionState } from './version-timeline.js'

function finalState(overrides: Partial<VersionState> = {}): VersionState {
  return {
    timestamp: new Date('2022-01-01T00:00:00.000Z'),
    title: 'U1 Stoerung',
    description: 'Text',
    descriptionHtml: '<p>Text</p>',
    status: 'active',
    startTime: new Date('2022-01-01T01:00:00.000Z'),
    endTime: null,
    resumeTime: null,
    contentHash: 'hash',
    ...overrides,
  }
}

function memberAt(
  id: number,
  iso: string,
  overrides: Partial<MapDisruptionMember> = {},
): MapDisruptionMember {
  return {
    trafficInfoId: id,
    timestampCreated: new Date(iso),
    priority: null,
    owner: null,
    ...overrides,
  }
}

describe('mapToDisruptionSpec', () => {
  it('classifies elevator category -1 regardless of title', () => {
    const spec = mapToDisruptionSpec({
      categoryId: -1,
      finalState: finalState({ title: 'Aufzug ausser Betrieb' }),
      members: [memberAt(1, '2022-01-01T00:00:00.000Z')],
      lineNames: [],
      elevatorByTrafficInfoId: new Map(),
    })

    expect(spec.kind).toBe('elevator')
    expect(spec.isNews).toBe(false)
  })

  it('flags category 13296 as news', () => {
    const spec = mapToDisruptionSpec({
      categoryId: 13296,
      finalState: finalState({ title: 'Allgemeine Meldung' }),
      members: [memberAt(1, '2022-01-01T00:00:00.000Z')],
      lineNames: [],
      elevatorByTrafficInfoId: new Map(),
    })

    expect(spec.isNews).toBe(true)
  })

  it('classifies isStopChange via the shared classifier', () => {
    const stopChange = mapToDisruptionSpec({
      categoryId: 3,
      finalState: finalState({ title: 'Haltestelle Beispielgasse aufgelassen' }),
      members: [memberAt(1, '2022-01-01T00:00:00.000Z')],
      lineNames: [],
      elevatorByTrafficInfoId: new Map(),
    })
    expect(stopChange.isStopChange).toBe(true)

    const regular = mapToDisruptionSpec({
      categoryId: 3,
      finalState: finalState({ title: 'U1 Stoerung' }),
      members: [memberAt(1, '2022-01-01T00:00:00.000Z')],
      lineNames: [],
      elevatorByTrafficInfoId: new Map(),
    })
    expect(regular.isStopChange).toBe(false)
  })

  it('takes priority/owner and elevator kind_meta from the latest member, not the first', () => {
    const early = memberAt(1, '2022-01-01T00:00:00.000Z', { priority: 1, owner: 'OLD' })
    const late = memberAt(2, '2022-01-02T00:00:00.000Z', { priority: 2, owner: 'NEW' })
    const elevatorByTrafficInfoId = new Map([
      [1, { reason: 'alt', location: null, station: null, status: null, towards: null }],
      [2, { reason: 'neu', location: null, station: null, status: null, towards: null }],
    ])

    const spec = mapToDisruptionSpec({
      categoryId: -1,
      finalState: finalState(),
      members: [early, late],
      lineNames: [],
      elevatorByTrafficInfoId,
    })

    expect(spec.providerMeta).toEqual({ priority: 2, owner: 'NEW' })
    expect(spec.kindMeta).toEqual({
      reason: 'neu',
      location: null,
      station: null,
      status: null,
      towards: null,
    })
  })

  it('has no kind_meta when no member has an elevator row', () => {
    const spec = mapToDisruptionSpec({
      categoryId: 3,
      finalState: finalState(),
      members: [memberAt(1, '2022-01-01T00:00:00.000Z')],
      lineNames: ['U1'],
      elevatorByTrafficInfoId: new Map(),
    })

    expect(spec.kindMeta).toBeNull()
  })

  it("builds the slug context from the final state's title/start time and the resolved line names", () => {
    const spec = mapToDisruptionSpec({
      categoryId: 3,
      finalState: finalState({
        title: 'Gleisarbeiten',
        startTime: new Date('2026-08-01T00:00:00.000Z'),
      }),
      members: [memberAt(1, '2022-01-01T00:00:00.000Z')],
      lineNames: ['U1'],
      elevatorByTrafficInfoId: new Map(),
    })

    expect(spec.slugContext).toEqual({
      lineNames: ['U1'],
      title: 'Gleisarbeiten',
      startTimeSeconds: Math.floor(new Date('2026-08-01T00:00:00.000Z').getTime() / 1000),
    })
  })

  it('marks the grouping key as deleted when the final state is deleted', () => {
    const active = mapToDisruptionSpec({
      categoryId: 3,
      finalState: finalState({ status: 'active' }),
      members: [memberAt(1, '2022-01-01T00:00:00.000Z')],
      lineNames: [],
      elevatorByTrafficInfoId: new Map(),
    })
    const deleted = mapToDisruptionSpec({
      categoryId: 3,
      finalState: finalState({ status: 'deleted' }),
      members: [memberAt(1, '2022-01-01T00:00:00.000Z')],
      lineNames: [],
      elevatorByTrafficInfoId: new Map(),
    })

    expect(active.groupingKey).not.toBe(deleted.groupingKey)
  })
})

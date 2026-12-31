// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { reconstructVersionTimeline } from './version-timeline.js'
import type { TimelineMember, TimelineUpdate } from './version-timeline.js'

const T0 = new Date('2022-01-01T00:00:00.000Z')

function member(id: number, offsetMinutes: number, descriptionHtml: string): TimelineMember {
  return {
    trafficInfoId: id,
    timestampCreated: new Date(T0.getTime() + offsetMinutes * 60_000),
    title: 'U1 Stoerung',
    descriptionHtml,
    startTime: null,
    endTime: null,
    resumeTime: null,
  }
}

function update(
  updateId: number,
  trafficInfoId: number,
  offsetMinutes: number,
  descriptionHtml: string,
): TimelineUpdate {
  return {
    updateId,
    trafficInfoId,
    timestamp: new Date(T0.getTime() + offsetMinutes * 60_000),
    descriptionHtml,
  }
}

describe('reconstructVersionTimeline', () => {
  it('produces exactly one version for a single member with no updates', () => {
    const states = reconstructVersionTimeline({
      categoryId: 3,
      members: [member(1, 0, 'Erste Meldung')],
      updates: [],
      deletedAt: null,
      mediaUrlPrefix: null,
    })

    expect(states).toHaveLength(1)
    expect(states[0]?.description).toBe('Erste Meldung')
    expect(states[0]?.status).toBe('active')
  })

  it('collapses many byte-identical members into a single version (the 3785-member-group case)', () => {
    const members = Array.from({ length: 20 }, (_, i) =>
      member(i + 1, i * 10, 'Immer gleicher Text'),
    )

    const states = reconstructVersionTimeline({
      categoryId: 3,
      members,
      updates: [],
      deletedAt: null,
      mediaUrlPrefix: null,
    })

    expect(states).toHaveLength(1)
    expect(states[0]?.timestamp).toEqual(members[0]?.timestampCreated)
  })

  it('produces one version per genuinely distinct description, interleaved across members', () => {
    const states = reconstructVersionTimeline({
      categoryId: 3,
      members: [member(1, 0, 'Start'), member(2, 5, 'Start')],
      updates: [
        update(101, 1, 10, 'Update A'),
        update(102, 2, 20, 'Update B'),
        update(103, 1, 15, 'Update A'), // same text again, different member -> collapses away
      ],
      deletedAt: null,
      mediaUrlPrefix: null,
    })

    expect(states.map((s) => s.description)).toEqual(['Start', 'Update A', 'Update B'])
  })

  it("inherits each member's own start/end/resume times, not a group-wide constant", () => {
    const early: TimelineMember = {
      ...member(1, 0, 'Text'),
      startTime: new Date('2022-01-01T01:00:00.000Z'),
    }
    const later: TimelineMember = {
      ...member(2, 30, 'Text geaendert'),
      startTime: new Date('2022-01-01T02:00:00.000Z'),
    }

    const states = reconstructVersionTimeline({
      categoryId: 3,
      members: [early, later],
      updates: [],
      deletedAt: null,
      mediaUrlPrefix: null,
    })

    expect(states).toHaveLength(2)
    expect(states[0]?.startTime).toEqual(early.startTime)
    expect(states[1]?.startTime).toEqual(later.startTime)
  })

  it('appends a final deleted version at deletedAt, carrying forward the last active content', () => {
    const deletedAt = new Date(T0.getTime() + 60 * 60_000)
    const states = reconstructVersionTimeline({
      categoryId: 3,
      members: [member(1, 0, 'Letzter Stand')],
      updates: [],
      deletedAt,
      mediaUrlPrefix: null,
    })

    expect(states).toHaveLength(2)
    expect(states[1]?.status).toBe('deleted')
    expect(states[1]?.timestamp).toEqual(deletedAt)
    expect(states[1]?.description).toBe('Letzter Stand')
    expect(states[1]?.contentHash).not.toBe(states[0]?.contentHash)
  })

  it('sanitizes HTML and derives plaintext consistently with the live importer', () => {
    const states = reconstructVersionTimeline({
      categoryId: 3,
      members: [member(1, 0, '<script>alert(1)</script><p>Sicherer Text</p>')],
      updates: [],
      deletedAt: null,
      mediaUrlPrefix: null,
    })

    expect(states[0]?.descriptionHtml).not.toContain('<script>')
    expect(states[0]?.description).toBe('Sicherer Text')
  })
})

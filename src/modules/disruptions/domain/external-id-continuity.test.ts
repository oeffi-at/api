// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { assessExternalIdContinuity, hasMemberContentChanged } from './external-id-continuity.js'
import type { ExternalIdContinuityInput, MemberPresenceState } from './external-id-continuity.js'
import type { EventContent } from './event-cause.js'

const RESCUE: EventContent = {
  title: 'Fahrtbehinderung\nwegen Rettungseinsatz',
  description: 'Fahrtbehinderung\nwegen Rettungseinsatz',
  lineNames: ['18'],
}
const POLICE: EventContent = {
  title: 'Fahrtbehinderung\nwegen Polizeieinsatz',
  description: 'Fahrtbehinderung\nwegen Polizeieinsatz',
  lineNames: ['18'],
}
const EVENT: EventContent = {
  title: 'Veranstaltung\nBetrieb ab Schlachthausgasse',
  description: 'Veranstaltung\nBetrieb ab Schlachthausgasse',
  lineNames: ['18'],
}
const STOPS_X: EventContent = {
  title: 'Züge halten',
  description: 'in der Tokiostraße',
  lineNames: ['26'],
}
const STOPS_Y: EventContent = {
  title: 'Züge halten',
  description: 'bei Linie 25',
  lineNames: ['26'],
}

function input(overrides: {
  status?: 'active' | 'deleted'
  presence?: MemberPresenceState | undefined
  previous?: EventContent | null
  incoming: EventContent
}): ExternalIdContinuityInput {
  const previous = overrides.previous === undefined ? RESCUE : overrides.previous
  return {
    previous: {
      status: overrides.status ?? 'active',
      presence: 'presence' in overrides ? overrides.presence : 'present',
      content: previous,
    },
    incoming: {
      content: overrides.incoming,
      // The same helper the repository uses (a hand-rolled title/description
      // comparison here once hid that a line switch never reached rule 4).
      contentChanged: hasMemberContentChanged(previous, overrides.incoming),
    },
  }
}

describe('assessExternalIdContinuity', () => {
  it('splits a continuously observed slot whose cause changes, although the category stays 3 (line 18)', () => {
    expect(assessExternalIdContinuity(input({ previous: RESCUE, incoming: POLICE }))).toBe(
      'diverged',
    )
    expect(assessExternalIdContinuity(input({ previous: POLICE, incoming: EVENT }))).toBe(
      'diverged',
    )
  })

  it('splits after a confirmed absence even when the text is identical', () => {
    expect(
      assessExternalIdContinuity(input({ presence: 'absent', previous: POLICE, incoming: POLICE })),
    ).toBe('diverged')
  })

  it('splits after a confirmed absence when the text differs', () => {
    expect(
      assessExternalIdContinuity(
        input({ presence: 'absent', previous: STOPS_X, incoming: STOPS_Y }),
      ),
    ).toBe('diverged')
  })

  it('does not treat a long time without observation as absence (import/provider outage): same text', () => {
    // presence stays `present` because no accepted snapshot missed the slot —
    // whatever the wall-clock gap since the last sighting was.
    expect(
      assessExternalIdContinuity(
        input({ presence: 'present', previous: POLICE, incoming: POLICE }),
      ),
    ).toBe('continuous')
  })

  it('does not treat a long time without observation as absence: changed text with unknown identity', () => {
    expect(
      assessExternalIdContinuity(
        input({ presence: 'present', previous: STOPS_X, incoming: STOPS_Y }),
      ),
    ).toBe('continuous')
  })

  it('keeps a continuously observed slot whose text changes after days without a recognisable cause', () => {
    // Content age is no split signal (ADR-0037) — only presence and identity are.
    expect(assessExternalIdContinuity(input({ previous: STOPS_X, incoming: STOPS_Y }))).toBe(
      'continuous',
    )
  })

  it('keeps a slot that missed only one accepted snapshot (pending is not confirmed)', () => {
    expect(
      assessExternalIdContinuity(
        input({ presence: 'pending', previous: STOPS_X, incoming: STOPS_Y }),
      ),
    ).toBe('continuous')
    expect(
      assessExternalIdContinuity(
        input({ presence: 'pending', previous: POLICE, incoming: POLICE }),
      ),
    ).toBe('continuous')
  })

  it('keeps a slot that is still delivered after its provider end time passed', () => {
    // The end time is not an input any more; still present + same cause = same event.
    const extended = { ...RESCUE, description: `${RESCUE.description}\nVerlängert` }
    expect(assessExternalIdContinuity(input({ previous: RESCUE, incoming: extended }))).toBe(
      'continuous',
    )
  })

  it('treats a reused id on an already-deleted disruption as diverged, regardless of content', () => {
    expect(
      assessExternalIdContinuity(input({ status: 'deleted', previous: RESCUE, incoming: RESCUE })),
    ).toBe('diverged')
  })

  it('treats a pre-ADR-0035 reference without member state like a present one', () => {
    expect(
      assessExternalIdContinuity(
        input({ presence: undefined, previous: POLICE, incoming: POLICE }),
      ),
    ).toBe('continuous')
    expect(
      assessExternalIdContinuity(input({ presence: undefined, previous: RESCUE, incoming: EVENT })),
    ).toBe('diverged')
  })

  it('has no identity evidence without the previous member content', () => {
    expect(assessExternalIdContinuity(input({ previous: null, incoming: EVENT }))).toBe(
      'continuous',
    )
  })

  it('keeps explicit synonyms together', () => {
    const accident = { title: 'Verkehrsunfall', description: 'Verkehrsunfall', lineNames: ['31'] }
    const foreign = {
      title: 'Fahrtbehinderung\nFremder Verkehrsunfall',
      description: '',
      lineNames: ['31'],
    }
    expect(assessExternalIdContinuity(input({ previous: accident, incoming: foreign }))).toBe(
      'continuous',
    )
  })

  it('splits when the member moves to entirely different lines', () => {
    const line25 = { ...STOPS_X, lineNames: ['25'] }
    const line71 = { ...STOPS_Y, lineNames: ['71'] }
    expect(assessExternalIdContinuity(input({ previous: line25, incoming: line71 }))).toBe(
      'diverged',
    )
  })

  it('splits when only the lines switch to a disjoint set — same title and description', () => {
    const line25 = { ...STOPS_X, lineNames: ['25'] }
    const line71 = { ...STOPS_X, lineNames: ['71'] }
    expect(assessExternalIdContinuity(input({ previous: line25, incoming: line71 }))).toBe(
      'diverged',
    )
  })

  it('keeps the same text when a line is added to an overlapping set', () => {
    const line25 = { ...STOPS_X, lineNames: ['25'] }
    const lines25and71 = { ...STOPS_X, lineNames: ['25', '71'] }
    expect(assessExternalIdContinuity(input({ previous: line25, incoming: lines25and71 }))).toBe(
      'continuous',
    )
  })

  it('keeps the legacy fallback (no member line names) continuous when the text is the same', () => {
    const legacy = { ...STOPS_X, lineNames: [] }
    const line25 = { ...STOPS_X, lineNames: ['25'] }
    expect(assessExternalIdContinuity(input({ previous: legacy, incoming: line25 }))).toBe(
      'continuous',
    )
  })
})

describe('hasMemberContentChanged', () => {
  it('counts a changed line set as a content change', () => {
    expect(
      hasMemberContentChanged({ ...STOPS_X, lineNames: ['25'] }, { ...STOPS_X, lineNames: ['71'] }),
    ).toBe(true)
  })

  it('ignores line order, duplicates and surrounding whitespace', () => {
    expect(
      hasMemberContentChanged(
        { ...STOPS_X, lineNames: ['71', '25'] },
        { ...STOPS_X, lineNames: ['25', ' 71', '25'] },
      ),
    ).toBe(false)
  })

  it('treats missing and empty line lists alike', () => {
    expect(
      hasMemberContentChanged({ ...STOPS_X, lineNames: null }, { ...STOPS_X, lineNames: [] }),
    ).toBe(false)
  })

  it('counts a changed title or description', () => {
    expect(hasMemberContentChanged(STOPS_X, STOPS_Y)).toBe(true)
    expect(hasMemberContentChanged(STOPS_X, { ...STOPS_X, title: 'Züge halten nicht' })).toBe(true)
  })

  it('counts unknown previous content as changed', () => {
    expect(hasMemberContentChanged(null, STOPS_X)).toBe(true)
  })
})

describe('assessExternalIdContinuity — word-identical resumption', () => {
  const NOTICE: EventContent = {
    title: 'Haltestelle Donaufelder Straße',
    description: 'Wegen Bauarbeiten wird die Haltestelle verlegt.',
    lineNames: ['26E'],
  }

  function resumable(
    status: 'active' | 'deleted',
    presence: MemberPresenceState | undefined,
    incoming: EventContent,
  ) {
    const base = input({ status, presence, previous: NOTICE, incoming })
    return { ...base, previous: { ...base.previous, resumable: true } }
  }

  it('resumes a concluded or absent member that comes back word-identical', () => {
    expect(assessExternalIdContinuity(resumable('deleted', 'pending', NOTICE))).toBe('resumed')
    expect(assessExternalIdContinuity(resumable('active', 'absent', NOTICE))).toBe('resumed')
  })

  it('still splits when the text changed, even if flagged resumable', () => {
    expect(
      assessExternalIdContinuity(
        resumable('deleted', 'pending', { ...NOTICE, description: 'Andere Baustelle' }),
      ),
    ).toBe('diverged')
  })

  it('keeps rules 1 and 2 without the resumption flag', () => {
    expect(
      assessExternalIdContinuity(input({ status: 'deleted', previous: NOTICE, incoming: NOTICE })),
    ).toBe('diverged')
  })
})

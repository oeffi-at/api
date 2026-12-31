// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { assessEventIdentity, eventLineSet, extractEventCauses } from './event-cause.js'

function content(title: string, description = title, lineNames: string[] = []) {
  return { title, description, lineNames }
}

describe('extractEventCauses', () => {
  // Einzelanalyse 6-Monats-Export 2026-12-04 (Bericht „Einzelanalyse 6 Monate“ vom 2026-12-04):
  // the most frequent titles that named no cause so far.
  it.each([
    ['71: Aktuelle Wetterlage', ['weather']],
    ['Fahrtbehinderung wegen Witterung', ['weather']],
    ['Witterung\nBetrieb ab Fickeysstraße', ['weather']],
    ['5: Beschädigte Oberleitung', ['overhead_line']],
    ['Oberleitungsgebr\nBetrieb ab Hofwiesengasse', ['overhead_line']],
    ['10: Beschädigte Oberleitung durch einen LKW', ['overhead_line']],
    ['2: Gegenstände auf der Oberleitung', ['overhead_line']],
    ['52: Schadhafter PKW', ['obstruction']],
    ['Schadhafter Pkw\nBetrieb ab Anschützgasse', ['obstruction']],
    ['Fahrtbehinderung\nSchadhafter LKW', ['obstruction']],
    ['37, 38: Gegenstände im Gleis', ['obstruction']],
    ['9: Gegenstände auf der Fahrbahn', ['obstruction']],
    ['49: Tiere im Gleis', ['obstruction']],
    ['U1: Stellwerksstörung', ['signal']],
    ['13A: Verkehrsüberlastung', ['traffic']],
    ['Fahrtbehinderung\nVerkehrsstörung', ['traffic']],
    ['16A, 17A: Störung an einem Bahnübergang', ['level_crossing']],
    ['Bahnschranken\nBetrieb ab Hütteldorf', ['level_crossing']],
    ['Gasrohrgebrechen\nUmleitung', ['gas']],
    ['U6: Vandalismus', ['vandalism']],
  ])('%s → %s', (title, expected) => {
    expect([...extractEventCauses(content(title)).causes]).toEqual(expected)
  })

  it('keeps generic wording without a cause', () => {
    for (const title of ['U4: Betriebsstörung', 'U2: Verspätungen', 'Busse halten\nHoßplatz 11']) {
      expect(extractEventCauses(content(title)).causes.size).toBe(0)
    }
  })

  it('reads the cause from real feed titles (live scan 2026-09)', () => {
    expect([
      ...extractEventCauses(content('Fahrtbehinderung\nwegen Rettungseinsatz')).causes,
    ]).toEqual(['rescue'])
    expect([
      ...extractEventCauses(content('Fahrtbehinderung\nwegen Polizeieinsatz')).causes,
    ]).toEqual(['police'])
    expect([
      ...extractEventCauses(content('Feuerwehreinsatz\nBetrieb ab Atzgersdorf, Kirchenplatz'))
        .causes,
    ]).toEqual(['fire'])
    expect([
      ...extractEventCauses(content('Veranstaltung\nBetrieb ab Schlachthausgasse >')).causes,
    ]).toEqual(['event'])
    expect([...extractEventCauses(content('Fahrtbehinderung\nSchadhafter Zug')).causes]).toEqual([
      'vehicle',
    ])
    expect([...extractEventCauses(content('Verspätung\nschadhaftes Fahrzeug')).causes]).toEqual([
      'vehicle',
    ])
    expect([...extractEventCauses(content('25, 26, 27: Gleisbauarbeiten')).causes]).toEqual([
      'construction',
    ])
    expect([
      ...extractEventCauses(content('Wasserrohrgebrechen\nBetrieb bis Wallensteinstraße')).causes,
    ]).toEqual(['water'])
    expect([...extractEventCauses(content('Fahrleitungsgebrechen\nUmleitung bis')).causes]).toEqual(
      ['overhead_line'],
    )
    expect([...extractEventCauses(content('U3: Verunreinigung')).causes]).toEqual(['contamination'])
  })

  it('treats explicit synonyms as one cause', () => {
    expect([
      ...extractEventCauses(content('Fahrtbehinderung\nFremder Verkehrsunfall')).causes,
    ]).toEqual(['accident'])
    expect([
      ...extractEventCauses(content('Fremdunfall\nBetrieb ab Liechtenwerder')).causes,
    ]).toEqual(['accident'])
    expect([
      ...extractEventCauses(content('Falschparker\nBetrieb ab Rosensteingasse')).causes,
    ]).toEqual(['obstruction'])
    expect([...extractEventCauses(content('Fahrtbehinderung\nPKW im Gleis')).causes]).toEqual([
      'obstruction',
    ])
  })

  it('yields no cause for generic wording', () => {
    for (const title of [
      'Züge halten\nWähringer Gürtel 164',
      'Betrieb ab Schlachthausgasse',
      'U1: Betriebsstörung',
      'U4: Verspätungen',
    ]) {
      expect(extractEventCauses(content(title)).source).toBe('none')
    }
  })

  it('prefers the title and only falls back to the description when the title names no cause', () => {
    const fromTitle = extractEventCauses({
      title: 'Veranstaltung',
      description: 'Betrieb ab Schlachthausgasse nach dem vorangegangenen Polizeieinsatz',
    })
    expect(fromTitle).toEqual({ causes: new Set(['event']), source: 'title' })

    const fromDescription = extractEventCauses({
      title: 'Züge halten',
      description: 'wegen eines Rettungseinsatzes',
    })
    expect(fromDescription).toEqual({ causes: new Set(['rescue']), source: 'description' })
  })

  it('keeps every cause a title itself names', () => {
    expect(extractEventCauses(content('Verkehrsunfall und Rettungseinsatz')).causes).toEqual(
      new Set(['accident', 'rescue']),
    )
  })
})

describe('assessEventIdentity', () => {
  it('treats rescue → police → event as different events (live case line 18)', () => {
    const rescue = content('Fahrtbehinderung\nwegen Rettungseinsatz')
    const police = content('Fahrtbehinderung\nwegen Polizeieinsatz')
    const event = content('Veranstaltung\nBetrieb ab Schlachthausgasse')
    expect(assessEventIdentity(rescue, police)).toBe('different')
    expect(assessEventIdentity(police, event)).toBe('different')
  })

  it('has no umbrella families: accident, fire and rescue stay distinct', () => {
    expect(assessEventIdentity(content('Rettungseinsatz'), content('Verkehrsunfall'))).toBe(
      'different',
    )
    expect(assessEventIdentity(content('Polizeieinsatz'), content('Feuerwehreinsatz'))).toBe(
      'different',
    )
    expect(assessEventIdentity(content('Fremder Verkehrsunfall'), content('Schadhafter Zug'))).toBe(
      'different',
    )
  })

  it('treats explicit synonyms as the same event', () => {
    expect(
      assessEventIdentity(
        content('Verkehrsunfall'),
        content('Fahrtbehinderung\nFremder Verkehrsunfall'),
      ),
    ).toBe('same')
    expect(assessEventIdentity(content('Falschparker'), content('PKW im Gleis'))).toBe('same')
  })

  it('does not let a description that still mentions the old cause mask a title change', () => {
    const previous = { title: 'Polizeieinsatz', description: 'Wegen eines Polizeieinsatzes ...' }
    const incoming = {
      title: 'Veranstaltung',
      description: 'Betrieb ab Schlachthausgasse nach dem vorangegangenen Polizeieinsatz',
    }
    expect(assessEventIdentity(previous, incoming)).toBe('different')
  })

  it('stays the same event when only the generic description changes', () => {
    const previous = { title: 'Rettungseinsatz', description: 'Betrieb ab Penzinger Straße' }
    const incoming = {
      title: 'Rettungseinsatz',
      description: 'Betrieb ab Penzinger Straße, Ersatzbusse eingerichtet',
    }
    expect(assessEventIdentity(previous, incoming)).toBe('same')
  })

  it('is unknown when either side names no cause', () => {
    expect(
      assessEventIdentity(content('Verkehrsunfall'), content('Züge halten\nin der Tokiostraße')),
    ).toBe('unknown')
    expect(assessEventIdentity(content('Züge halten in X'), content('Züge halten in Y'))).toBe(
      'unknown',
    )
  })

  it('treats disjoint line sets as different events, but ignores missing line data', () => {
    expect(
      assessEventIdentity(content('Züge halten', 'x', ['25']), content('Züge halten', 'y', ['71'])),
    ).toBe('different')
    expect(
      assessEventIdentity(content('Züge halten', 'x', ['25']), content('Züge halten', 'y', [])),
    ).toBe('unknown')
    expect(
      assessEventIdentity(
        content('Veranstaltung', 'x', ['18', '11A']),
        content('Veranstaltung', 'y', ['18']),
      ),
    ).toBe('same')
  })

  it('compares line sets with the same normalisation as hasMemberContentChanged', () => {
    // Changed text without a cause, lines only differ in whitespace: no split.
    expect(
      assessEventIdentity(
        content('Züge halten', 'in X', ['25']),
        content('Züge halten', 'in Y', [' 25', '']),
      ),
    ).toBe('unknown')
  })
})

describe('eventLineSet', () => {
  it('trims, drops empty names and ignores order and duplicates', () => {
    expect(eventLineSet([' 71', '25', '', '25'])).toEqual(new Set(['71', '25']))
    expect(eventLineSet(null)).toEqual(new Set())
  })
})

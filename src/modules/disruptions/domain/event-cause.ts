// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * ADR-0037: the real-world *cause* a Wiener Linien message names, used to
 * decide whether a reused external_id still describes the same event.
 *
 * Why text and not the feed category: WL's automated per-stop messages are
 * named `R<rbl>-<LineID>` (e.g. `R3606-118` = RBL 3606 on LineID 118, i.e.
 * line 18). That name is a *slot* for "this stop on this line", not an event
 * id — every new event there reuses it. Almost all of them carry the same
 * coarse category 3 ("Störung Kurz"), so category equality says nothing
 * about event identity (live case 2026-09-27: one slot went Rettungseinsatz
 * → Polizeieinsatz → Veranstaltung within 30 minutes, category 3 and start
 * time unchanged throughout).
 *
 * Deliberately fine-grained: rescue, police and fire operations and
 * accidents are separate causes. Only explicit synonyms share a cause (e.g.
 * "Falschparker" and "PKW im Gleis" both mean `obstruction`). There are no
 * umbrella families — "both are some kind of Einsatz" must never make two
 * messages the same event.
 *
 * The title is authoritative. The description is only consulted when the
 * title names no cause at all: a new message whose description still
 * mentions the previous event ("…nach dem vorangegangenen Polizeieinsatz")
 * must not look like a continuation of that event.
 *
 * Generic wording (Betriebsstörung, Verspätung, "Züge halten", "Betrieb ab")
 * yields no cause — the comparison is then `unknown`, never a guess.
 *
 * Pure function — no DB access — see event-cause.test.ts.
 */

export const EVENT_CAUSES = [
  'rescue',
  'police',
  'fire',
  'accident',
  'obstruction',
  'event',
  'demonstration',
  'construction',
  'vehicle',
  'power',
  'overhead_line',
  'signal',
  'switch',
  'track',
  'water',
  'weather',
  'contamination',
  'traffic',
  'level_crossing',
  'gas',
  'vandalism',
] as const

export type EventCause = (typeof EVENT_CAUSES)[number]

/**
 * Patterns run against folded text (lowercase, umlauts expanded, see
 * foldText). Word stems, because German compounds put the cause anywhere
 * ("Rettungseinsatz", "Gleisbauarbeiten"). Extend only with real feed
 * examples — the same discipline as kind-classifier.ts's title patterns.
 */
const CAUSE_PATTERNS: ReadonlyArray<readonly [EventCause, RegExp]> = [
  ['rescue', /rettungseinsatz|notarzteinsatz|rettungsdiensteinsatz/],
  ['police', /polizeieinsatz/],
  ['fire', /feuerwehreinsatz/],
  ['accident', /verkehrsunfall|fremdunfall|\bunfall\b/],
  [
    'obstruction',
    /falschparker|(pkw|fahrzeug|auto) im gleis|schadhafte[rsn]? (pkw|lkw)|gegenst(and|aende?) (im gleis|auf der fahrbahn)|tiere? im gleis/,
  ],
  ['event', /veranstaltung/],
  ['demonstration', /demonstration|kundgebung/],
  ['construction', /(bau|gleis)arbeiten|baustelle/],
  ['vehicle', /schadhafte[rsn]? (zug|bus|fahrzeug|garnitur)|fahrzeugschaden|fahrzeuggebrechen/],
  ['power', /stromstoerung|stromausfall/],
  ['overhead_line', /fahrleitung|oberleitung/],
  ['signal', /signalstoerung|signalschaden|stellwerksstoerung/],
  ['switch', /weichenstoerung|weichenschaden/],
  ['track', /gleisschaden|schienenbruch/],
  ['water', /wasserrohr/],
  ['weather', /unwetter|\bsturm\b|schneefall|glatteis|witterung|wetterlage/],
  ['contamination', /verunreinigung/],
  ['traffic', /verkehrsueberlastung|verkehrsstoerung/],
  ['level_crossing', /bahnuebergang|bahnschranke/],
  ['gas', /gasrohr|gasgebrechen/],
  ['vandalism', /vandalismus/],
]

export function foldText(text: string): string {
  return text
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .replace(/\s+/g, ' ')
}

function causesIn(text: string): Set<EventCause> {
  const folded = foldText(text)
  const causes = new Set<EventCause>()
  for (const [cause, pattern] of CAUSE_PATTERNS) {
    if (pattern.test(folded)) causes.add(cause)
  }
  return causes
}

export interface EventCauses {
  causes: ReadonlySet<EventCause>
  /** Where the causes came from — the title wins; the description is only a fallback. */
  source: 'title' | 'description' | 'none'
}

export function extractEventCauses(content: { title: string; description: string }): EventCauses {
  const fromTitle = causesIn(content.title)
  if (fromTitle.size > 0) return { causes: fromTitle, source: 'title' }
  const fromDescription = causesIn(content.description)
  if (fromDescription.size > 0) return { causes: fromDescription, source: 'description' }
  return { causes: fromDescription, source: 'none' }
}

export interface EventContent {
  title: string
  description: string
  /** Line names the message itself names; empty/absent = no line signal. */
  lineNames?: readonly string[] | null
}

export type EventIdentity = 'same' | 'different' | 'unknown'

/**
 * The one definition of "a message's line set" (ADR-0037): trimmed, empty
 * names dropped, order and duplicates irrelevant. Used both for the
 * identity rule below and for hasMemberContentChanged.
 */
export function eventLineSet(lineNames: readonly string[] | null | undefined): Set<string> {
  return new Set((lineNames ?? []).map((name) => name.trim()).filter((name) => name !== ''))
}

function disjoint<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  for (const item of a) if (b.has(item)) return false
  return true
}

/**
 * - `different`: both name a cause and the causes share nothing, or both
 *   name lines and the lines share nothing;
 * - `same`: both name a cause and at least one is shared;
 * - `unknown`: otherwise (no evidence either way).
 */
export function assessEventIdentity(previous: EventContent, incoming: EventContent): EventIdentity {
  const previousLines = eventLineSet(previous.lineNames)
  const incomingLines = eventLineSet(incoming.lineNames)
  if (previousLines.size > 0 && incomingLines.size > 0 && disjoint(previousLines, incomingLines)) {
    return 'different'
  }

  const previousCauses = extractEventCauses(previous).causes
  const incomingCauses = extractEventCauses(incoming).causes
  if (previousCauses.size === 0 || incomingCauses.size === 0) return 'unknown'
  return disjoint(previousCauses, incomingCauses) ? 'different' : 'same'
}

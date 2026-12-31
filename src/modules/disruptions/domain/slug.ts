// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Public slug generation for a Disruption's `public_id` (ADR-0007: "Slug
 * mit numerischem Fallback/Redirect" — decided in Phase 0, generation
 * strategy and collision handling specified here in Phase 2, as ADR-0007
 * explicitly deferred them).
 *
 * The base is `<lines>-<title-excerpt>-<year-month>` (falls back to
 * "stoerung" when no line is known and the title is empty/unslugifiable),
 * e.g. `u1-gleisarbeiten-2026-08` — matching the illustrative example in
 * ADR-0007. Collisions get a numeric suffix (`-2`, `-3`, ...).
 *
 * The slug is generated exactly once, at first creation of a Disruption,
 * and never regenerated on update — title changes on re-import must not
 * change a disruption's public URL (idempotency- and SEO-critical). Callers
 * enforce this by only calling buildSlugBase()/resolveSlugCollision() on
 * INSERT, never on UPDATE.
 *
 * v1 (buildSlugBase) stays exactly as it is: the legacy migration keeps
 * using it, so a re-run reproduces the slugs already published. v2
 * (buildSlugBaseV2, ADR-0041) was used for new Disruptions until ADR-0051;
 * since then every new Disruption gets v3 (buildSlugPrefixV3 plus a random
 * code, see randomSlugCode). Existing public_ids are never rewritten.
 *
 * Pure functions — no DB access — see slug.test.ts.
 */

import { randomInt } from 'node:crypto'

import { VIENNA_TIME_ZONE } from '../../../platform/time/vienna-date-input.js'

const GERMAN_TRANSLITERATION: Record<string, string> = {
  ä: 'ae',
  ö: 'oe',
  ü: 'ue',
  Ä: 'ae',
  Ö: 'oe',
  Ü: 'ue',
  ß: 'ss',
}

function slugify(text: string, maxLength: number): string {
  const transliterated = text.replace(/[äöüÄÖÜß]/g, (char) => GERMAN_TRANSLITERATION[char] ?? char)

  // Matches U+0300-U+036F, the Unicode "Combining Diacritical Marks" block
  // — what NFKD decomposition splits accented letters into (e.g.
  // é → e + U+0301). The character class below contains the literal
  // combining characters themselves (invisible in most editors/terminals),
  // not an escape sequence — that's intentional and correct, just easy to
  // mistake for empty at a glance.
  const COMBINING_DIACRITICS = /[̀-ͯ]/g
  const normalized = transliterated
    .toLowerCase()
    .normalize('NFKD')
    .replace(COMBINING_DIACRITICS, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')

  if (normalized.length <= maxLength) {
    return normalized
  }

  const truncated = normalized.slice(0, maxLength)
  const lastDash = truncated.lastIndexOf('-')
  return lastDash > 0 ? truncated.slice(0, lastDash) : truncated
}

export interface SlugInput {
  /** Line names already known at creation time (e.g. ['U1']), any order. */
  lineNames: string[]
  title: string
  /** Unix seconds; null if no start time is known. */
  startTimeSeconds: number | null
}

const FALLBACK_SLUG_PART = 'stoerung'
const MAX_LINE_PART_LENGTH = 10
const MAX_TITLE_PART_LENGTH = 40

export function buildSlugBase(input: SlugInput): string {
  const linePart =
    input.lineNames.length > 0
      ? [...new Set(input.lineNames)]
          .sort()
          .map((name) => slugify(name, MAX_LINE_PART_LENGTH))
          .filter((part) => part.length > 0)
          .join('-')
      : ''

  const titlePart = slugify(input.title, MAX_TITLE_PART_LENGTH)

  const datePart =
    input.startTimeSeconds !== null
      ? new Date(input.startTimeSeconds * 1000).toISOString().slice(0, 7) // YYYY-MM
      : null

  const parts = [
    linePart || null,
    titlePart || (linePart ? null : FALLBACK_SLUG_PART),
    datePart,
  ].filter((part): part is string => Boolean(part))

  return parts.join('-')
}

/**
 * ADR-0041 slug v2: `<lines>-<title-core>-<YYYY-MM-DD>`.
 *
 * Fixes what v1 does to real Wiener Linien titles (examples from the
 * 2026-09-27 data): the line repeated from a "18:" / "11, 71:" title prefix
 * (`18-18-veranstaltung`), a date repeated from the title
 * (`…-ab-14-09-2026-2026-08`), lexical line order (`18-6-62-wlb`), unbounded
 * line lists, and filler words crowding out the place
 * (`12a-gleisbauarbeiten-betrieb-ab`).
 *
 *  - lines: deduplicated, numeric-aware order, at most MAX_SLUG_LINES;
 *  - title core: a leading prefix naming this disruption's own lines is
 *    dropped, dates are dropped, then a short, fixed list of filler words;
 *    cut at a word boundary like v1. When only filler is left, the filler
 *    is kept; when nothing is left (a title that is just "18:"), the line
 *    part alone carries the slug;
 *  - date: the start day in Vienna local time (v1: UTC month).
 */
export function buildSlugBaseV2(input: SlugInput): string {
  const lines = [...new Set(input.lineNames)].sort((a, b) =>
    a.localeCompare(b, 'de', { numeric: true, sensitivity: 'base' }),
  )
  const linePart = lines
    .map((name) => slugify(name, MAX_LINE_PART_LENGTH))
    .filter((part) => part.length > 0)
    .slice(0, MAX_SLUG_LINES)
    .join('-')

  const titlePart =
    titleCore(input.title, lines, { dropFiller: true }) ||
    titleCore(input.title, lines, { dropFiller: false }) ||
    null

  const datePart =
    input.startTimeSeconds !== null ? viennaDay(new Date(input.startTimeSeconds * 1000)) : null

  return [linePart || null, titlePart ?? (linePart ? null : FALLBACK_SLUG_PART), datePart]
    .filter((part): part is string => Boolean(part))
    .join('-')
}

const MAX_SLUG_LINES = 3

/** A line designation as it appears in a title prefix: 18, 11A, U6, N25, WLB, D, "Rufbus N24", "SEV U1". */
const LINE_TOKEN = String.raw`(?:(?:rufbus|sev)\s+)?[a-z]{0,3}\d{0,3}[a-z]{0,2}`
const LINE_PREFIX = new RegExp(
  String.raw`^\s*(?:linien?\s+)?(${LINE_TOKEN}(?:\s*(?:,|und|&|/)\s*${LINE_TOKEN})*)\s*:\s*`,
  'i',
)

/**
 * "ab 14.09.2026", "am 03.10.2026", "ab 07. April 2026", "08.09." — with an
 * optional leading preposition, so no dangling "ab" is left behind. A
 * number with a dot before any other word stays ("4. Tor").
 */
const DATE_PATTERN =
  /(?:\b(?:ab|am|bis|vom|von)\s+)?\b\d{1,2}\.\s*(?:\d{1,2}\.(?:\s*\d{2,4})?|(?:jän|jan|feb|mär|mar|apr|mai|jun|jul|aug|sep|okt|nov|dez)[a-zä]*\.?(?:\s*\d{4})?)(?!\d)/gi

/** Pure filler — never a cause, place or line word. "betrieb ab" is dropped as a pair only. */
const FILLER_WORDS = new Set([
  'wegen',
  'ab',
  'bei',
  'in',
  'auf',
  'vor',
  'nach',
  'zur',
  'zum',
  'der',
  'die',
  'das',
  'den',
  'dem',
  'des',
  'und',
  'mit',
])

function titleCore(
  title: string,
  lines: readonly string[],
  options: { dropFiller: boolean },
): string {
  let text = title
  const prefix = LINE_PREFIX.exec(text)
  if (prefix) {
    const own = new Set(lines.map((line) => line.toLowerCase()))
    const tokens = prefix[1]!
      .split(/\s*(?:,|und|&|\/)\s*/i)
      .map((token) => token.trim().toLowerCase())
    // Only a prefix naming this disruption's own lines is redundant.
    if (tokens.some((token) => own.has(token))) text = text.slice(prefix[0].length)
  }
  text = text.replace(DATE_PATTERN, ' ')

  const words = slugify(text, Number.MAX_SAFE_INTEGER).split('-')
  const kept: string[] = []
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!
    if (!options.dropFiller) {
      kept.push(word)
      continue
    }
    if (word === 'betrieb' && words[i + 1] === 'ab') {
      i++
      continue
    }
    if (FILLER_WORDS.has(word)) continue
    kept.push(word)
  }
  return slugify(kept.join(' '), MAX_TITLE_PART_LENGTH)
}

const VIENNA_DAY = new Intl.DateTimeFormat('en-CA', {
  timeZone: VIENNA_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

/** YYYY-MM-DD of `date` in Vienna local time. */
function viennaDay(date: Date): string {
  return VIENNA_DAY.format(date)
}

/**
 * Appends a numeric suffix (-2, -3, ...) until `isTaken` reports the
 * candidate as free. `isTaken` is injected (not a DB call itself) so this
 * stays a synchronously-testable pure function — callers wire it to a real
 * uniqueness check against the `disruptions.public_id` column (e.g. a
 * prefix query collected into a Set beforehand).
 */
export function resolveSlugCollision(
  base: string,
  isTaken: (candidate: string) => boolean,
): string {
  if (!isTaken(base)) {
    return base
  }

  let suffix = 2
  while (isTaken(`${base}-${suffix}`)) {
    suffix += 1
  }
  return `${base}-${suffix}`
}

/**
 * ADR-0051 slug v3: `<line>-<YYYY-MM-DD>-<code>`.
 *
 *  - line: the first line named in a title prefix ("48A, 52: …" → 48a), as
 *    long as it is one of this disruption's lines or contains a digit
 *    (so "Info: …" is no line); otherwise the first of `lineNames` (feed
 *    order); otherwise `oebb` for ÖBB and `info` for everything else.
 *    Lower case, transliterated like v1/v2, without dashes, at most
 *    MAX_V3_LINE_LENGTH characters. The Badner Bahn is `wlb` (its line page).
 *  - date: the day of first sighting in Vienna local time, never in the
 *    future and never changing.
 *  - code: SLUG_V3_CODE_LENGTH random characters from SLUG_V3_ALPHABET,
 *    appended by the caller (randomSlugCode), unique across all v3 slugs
 *    (partial unique index from migration 20261205130000).
 *
 * Returns the prefix without the code, ending in the date.
 */
export function buildSlugPrefixV3(input: SlugV3Input): string {
  return `${v3LinePart(input)}-${viennaDay(input.firstSeenAt)}`
}

export interface SlugV3Input {
  /** Line names in feed order (e.g. ['1', '62', 'WLB']). */
  lineNames: string[]
  title: string
  providerId: string
  /** When the disruption was first seen (normally: now). */
  firstSeenAt: Date
}

/** 27 characters: digits 2–9 and consonants without l; no vowels (no words), no 0/o or 1/l mix-ups. */
export const SLUG_V3_ALPHABET = '23456789bcdfghjkmnpqrstvwxz'
export const SLUG_V3_CODE_LENGTH = 5
/**
 * Matches exactly the v3 slugs. The same expression is the predicate of the
 * partial unique index on the code (migration 20261205130000); queries that
 * should use that index must repeat it verbatim.
 */
export const SLUG_V3_PATTERN = `^[a-z0-9]+-[0-9]{4}-[0-9]{2}-[0-9]{2}-[${SLUG_V3_ALPHABET}]{${SLUG_V3_CODE_LENGTH}}$`

const MAX_V3_LINE_LENGTH = 12

/** Random v3 code; `random(n)` returns an integer in [0, n) — injectable for tests. */
export function randomSlugCode(random: (max: number) => number = randomInt): string {
  let code = ''
  for (let i = 0; i < SLUG_V3_CODE_LENGTH; i++)
    code += SLUG_V3_ALPHABET[random(SLUG_V3_ALPHABET.length)]
  return code
}

function v3LinePart(input: SlugV3Input): string {
  const prefix = LINE_PREFIX.exec(input.title)
  if (prefix) {
    const first = prefix[1]!
      .split(/\s*(?:,|und|&|\/)\s*/i)[0]!
      .trim()
      .replace(/^(?:rufbus|sev)\s+/i, '')
    const own = new Set(input.lineNames.map((line) => line.toLowerCase()))
    if (first && (own.has(first.toLowerCase()) || /\d/.test(first))) {
      const part = v3LineSlug(first)
      if (part) return part
    }
  }
  for (const name of input.lineNames) {
    const part = v3LineSlug(name)
    if (part) return part
  }
  return input.providerId === 'oebb' ? 'oebb' : 'info'
}

function v3LineSlug(name: string): string {
  const part = slugify(name, Number.MAX_SAFE_INTEGER).replace(/-/g, '').slice(0, MAX_V3_LINE_LENGTH)
  return part === 'lb' ? 'wlb' : part
}

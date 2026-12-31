// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { decode as decodeHtmlEntities } from 'he'

import { sanitize, toPlainText } from '../../../platform/security/html-sanitizer.js'

/**
 * Keeps the structure of already-sanitized German `description_html` intact
 * through an HTML-mode machine translation (ADR-0034):
 *
 *  - every `<img>` is swapped for an opaque token inside a
 *    `class="notranslate"` span, so the provider never sees (or rewrites)
 *    image markup, `src` or `alt` — locally mirrored news images keep their
 *    exact `/v1/media/…` URL;
 *  - every link's opening tag is swapped for `<a href="#oeffi-link-N">`, so
 *    the link text is still translated but the real `href` never leaves
 *    this process and cannot be altered;
 *  - every occurrence of a protected term (station names, policy version 2)
 *    in a text node is wrapped in a `class="notranslate"` span, so the
 *    provider keeps it verbatim (real: "Schottentor U" came back as
 *    "Bulkhead U"). The wrapper is dropped again by the sanitizer on restore.
 *
 * `restoreTranslatedHtml` puts the originals back only if every token came
 * back exactly once and nothing new appeared, re-runs the regular sanitizer
 * over the result, and then checks that the set of image sources and link
 * targets is exactly the source's. Anything else is rejected — a broken
 * translation is dropped (the German original stays visible), never
 * "repaired" by guessing.
 */

export interface ProtectedHtml {
  /** What is actually sent to the provider (and counted against the budget). */
  text: string
  images: string[]
  linkOpenTags: string[]
}

const IMG_TAG = /<img\b[^>]*>/gi
const A_OPEN_TAG = /<a\b[^>]*>/gi
const IMG_TOKEN = /\[\[\s*img\s*:\s*(\d+)\s*\]\]/gi
const LINK_MARKER_TAG = /<a\b[^>]*\bhref\s*=\s*["']#oeffi-link-(\d+)["'][^>]*>/gi
/** Anything that looks like a tag once a plain-text answer is decoded. */
const TAG_LIKE = /<\/?[a-z!][^>]*>/gi

/** Shorter terms are too likely to be ordinary words rather than names. */
const MIN_PROTECTED_TERM_LENGTH = 4

/**
 * A matcher for the given terms (e.g. station names), longest first so
 * "Parlament, U Volkstheater" wins over "Volkstheater". Matches only whole
 * words (no letter or digit directly before or after), case-sensitive.
 * `null` when no usable term is left.
 */
export function buildProtectedTermPattern(terms: Iterable<string>): RegExp | null {
  const unique = new Set<string>()
  for (const term of terms) {
    const trimmed = term.normalize('NFC').trim()
    if (trimmed.length >= MIN_PROTECTED_TERM_LENGTH) {
      unique.add(trimmed)
    }
  }
  if (unique.size === 0) {
    return null
  }
  const alternatives = [...unique]
    .sort((a, b) => b.length - a.length || a.localeCompare(b))
    .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives.join('|')})(?![\\p{L}\\p{N}])`, 'gu')
}

const TAG_SPLIT = /(<[^>]*>)/

function protectTerms(html: string, pattern: RegExp): string {
  return html
    .split(TAG_SPLIT)
    .map((part, index) =>
      // odd indices are the tags themselves — attributes are never touched
      index % 2 === 1
        ? part
        : part.replace(pattern, (term) => `<span class="notranslate">${term}</span>`),
    )
    .join('')
}

export function protectHtml(html: string, protectedTerms: RegExp | null = null): ProtectedHtml {
  const images: string[] = []
  const linkOpenTags: string[] = []
  const withTerms = protectedTerms ? protectTerms(html, protectedTerms) : html
  const withImages = withTerms.replace(IMG_TAG, (tag) => {
    images.push(tag)
    return `<span class="notranslate">[[img:${images.length - 1}]]</span>`
  })
  const text = withImages.replace(A_OPEN_TAG, (tag) => {
    linkOpenTags.push(tag)
    return `<a href="#oeffi-link-${linkOpenTags.length - 1}">`
  })
  return { text, images, linkOpenTags }
}

export type RestoreResult = { ok: true; html: string } | { ok: false; reason: string }

function countIndices(matches: IterableIterator<RegExpMatchArray>): Map<number, number> {
  const counts = new Map<number, number>()
  for (const match of matches) {
    const index = Number(match[1])
    counts.set(index, (counts.get(index) ?? 0) + 1)
  }
  return counts
}

function everyTokenExactlyOnce(counts: Map<number, number>, expected: number): boolean {
  if (counts.size !== expected) {
    return false
  }
  for (let i = 0; i < expected; i++) {
    if (counts.get(i) !== 1) {
      return false
    }
  }
  return true
}

function attributeValues(html: string, tag: 'img' | 'a', attribute: 'src' | 'href'): string[] {
  const tagPattern = new RegExp(`<${tag}\\b[^>]*>`, 'gi')
  const attrPattern = new RegExp(`\\b${attribute}\\s*=\\s*"([^"]*)"`, 'i')
  const values: string[] = []
  for (const match of html.matchAll(tagPattern)) {
    values.push(attrPattern.exec(match[0])?.[1] ?? '')
  }
  return values.sort()
}

function sameMultiset(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i])
}

/**
 * @param sourceHtml the sanitized German HTML that `protected_` was built from
 * @param mediaUrlPrefix same allowed-image prefix the importer sanitizes with (MEDIA_URL_PREFIX)
 */
export function restoreTranslatedHtml(
  sourceHtml: string,
  protected_: ProtectedHtml,
  translated: string,
  mediaUrlPrefix: string | null,
): RestoreResult {
  const imageCounts = countIndices(translated.matchAll(IMG_TOKEN))
  if (!everyTokenExactlyOnce(imageCounts, protected_.images.length)) {
    return { ok: false, reason: 'image placeholders missing, duplicated or unknown' }
  }
  const linkCounts = countIndices(translated.matchAll(LINK_MARKER_TAG))
  if (!everyTokenExactlyOnce(linkCounts, protected_.linkOpenTags.length)) {
    return { ok: false, reason: 'link markers missing, duplicated or unknown' }
  }
  const anchorCount = [...translated.matchAll(A_OPEN_TAG)].length
  if (anchorCount !== protected_.linkOpenTags.length) {
    return { ok: false, reason: 'translation introduced links' }
  }
  if (/<img\b/i.test(translated)) {
    return { ok: false, reason: 'translation introduced images' }
  }

  const restored = translated
    .replace(LINK_MARKER_TAG, (_tag, index: string) => protected_.linkOpenTags[Number(index)] ?? '')
    .replace(IMG_TOKEN, (_token, index: string) => protected_.images[Number(index)] ?? '')

  // The same sanitizer (and allowlist) the importer uses — whatever the
  // provider returned, only the allowlisted structure survives. The
  // `notranslate` wrapper spans are not on the allowlist and disappear here.
  const html = sanitize(restored, mediaUrlPrefix)

  if (html.includes('[[img') || html.includes('#oeffi-link-')) {
    return { ok: false, reason: 'placeholder left over after restore' }
  }
  return checkStructure(sourceHtml, html)
}

/** The sanitized translation must keep exactly the source's images and link targets, and not lose all text. */
function checkStructure(sourceHtml: string, html: string): RestoreResult {
  if (
    !sameMultiset(attributeValues(html, 'img', 'src'), attributeValues(sourceHtml, 'img', 'src'))
  ) {
    return { ok: false, reason: 'image sources changed' }
  }
  if (!sameMultiset(attributeValues(html, 'a', 'href'), attributeValues(sourceHtml, 'a', 'href'))) {
    return { ok: false, reason: 'link targets changed' }
  }
  if (toPlainText(sourceHtml) !== '' && toPlainText(html) === '') {
    return { ok: false, reason: 'translation lost all text' }
  }
  return { ok: true, html }
}

/**
 * A human replacement for an `html` translation (admin CLI): sanitized with
 * the same allowlist, and held to the same structure rule as a machine
 * result — a manual edit cannot drop an image or retarget a link either.
 */
export function sanitizeHumanTranslationHtml(
  sourceHtml: string,
  html: string,
  mediaUrlPrefix: string | null,
): RestoreResult {
  return checkStructure(sourceHtml, sanitize(html, mediaUrlPrefix))
}

// Any C0/C1 control character except tab and newline.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/

export type TextValidationResult = { ok: true; text: string } | { ok: false; reason: string }

/** Plain-text outputs (titles, history descriptions): trimmed, non-empty, no control characters, no runaway length. */
export function validateTranslatedText(source: string, translated: string): TextValidationResult {
  const text = translated.normalize('NFC').replace(/\r\n?/g, '\n').trim()
  if (source.trim() !== '' && text === '') {
    return { ok: false, reason: 'empty translation' }
  }
  if (CONTROL_CHARS.test(text)) {
    return { ok: false, reason: 'control characters in translation' }
  }
  if (text.length > source.length * 4 + 50) {
    return { ok: false, reason: 'translation implausibly long' }
  }
  return { ok: true, text }
}

/**
 * Occurrences as a plain substring. Deliberately not whole-word in the
 * answer: the provider sometimes glues a kept name to its neighbour
 * ("U6Neue Donau"), which must not reject an otherwise correct answer.
 */
function countOccurrences(text: string, term: string): number {
  return text.split(term).length - 1
}

function escapeHtmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** A plain text prepared by `protectPlainText`. */
export interface ProtectedPlainText {
  /** What is actually sent to the provider, in HTML mode. */
  html: string
  /** Every protected occurrence, in order — each must come back verbatim. */
  terms: string[]
}

/**
 * Plain texts (titles, history descriptions) that name a protected term
 * (station names) are sent in HTML mode instead, so the same `notranslate`
 * wrapper keeps the name verbatim: the text is escaped, every whole term is
 * wrapped and line breaks become `<br>`. Real: the title "U6: Neue Donau,
 * kein Halt Richtung Floridsdorf" came back as "U6: New Danube, …"
 * (2026-11-30). `null` when no term occurs — the text then goes out in
 * plain-text mode exactly as before.
 */
export function protectPlainText(
  text: string,
  protectedTerms: RegExp | null,
): ProtectedPlainText | null {
  if (!protectedTerms || text.search(protectedTerms) === -1) {
    return null
  }
  let html = ''
  let last = 0
  const terms: string[] = []
  for (const match of text.matchAll(protectedTerms)) {
    const start = match.index
    terms.push(match[0])
    html += escapeHtmlText(text.slice(last, start))
    html += `<span class="notranslate">${escapeHtmlText(match[0])}</span>`
    last = start + match[0].length
  }
  html += escapeHtmlText(text.slice(last))
  return { html: html.replace(/\n/g, '<br>'), terms }
}

/**
 * Back from the HTML-mode answer to `protectPlainText` to plain text: line
 * breaks restored, every tag dropped (also anything the provider added),
 * entities decoded, the blank the provider tends to leave next to a kept
 * name before punctuation removed ("Neue Donau ." → "Neue Donau."), then
 * the regular plain-text checks. Rejected when a protected term did not come
 * back verbatim exactly as often as in the source, or when decoding produced markup the
 * source did not have (a provider echoing escaped tags such as `&lt;br&gt;`).
 */
export function restoreTranslatedPlainText(
  source: string,
  protected_: ProtectedPlainText,
  translatedHtml: string,
): TextValidationResult {
  const text = decodeHtmlEntities(
    translatedHtml.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, ''),
  )
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ +([,.;:!?])/g, '$1')
    .replace(/ *\n */g, '\n')
  const tagsOf = (value: string) => (value.match(TAG_LIKE) ?? []).map((tag) => tag.toLowerCase())
  const sourceTags = new Set(tagsOf(source))
  if (tagsOf(text).some((tag) => !sourceTags.has(tag))) {
    return { ok: false, reason: 'translation introduced markup' }
  }
  // Each term must come back at least as often as it was protected (also
  // inside a longer protected name, "Volkstheater" in "Parlament, U
  // Volkstheater") and at most as often as it occurs in the source at all —
  // an unprotected word containing it ("Neue Donaubrücke") may be translated.
  for (const term of new Set(protected_.terms)) {
    const atLeast = protected_.terms.reduce((sum, t) => sum + countOccurrences(t, term), 0)
    const found = countOccurrences(text, term)
    if (found < atLeast || found > countOccurrences(source, term)) {
      return { ok: false, reason: 'protected term changed' }
    }
  }
  return validateTranslatedText(source, text)
}

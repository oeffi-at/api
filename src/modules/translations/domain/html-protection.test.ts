// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { sanitize, toPlainText } from '../../../platform/security/html-sanitizer.js'
import {
  buildProtectedTermPattern,
  protectHtml,
  protectPlainText,
  restoreTranslatedHtml,
  restoreTranslatedPlainText,
  sanitizeHumanTranslationHtml,
  validateTranslatedText,
} from './html-protection.js'

const PREFIX = '/v1/media/'
const SOURCE = sanitize(
  '<p>Wegen Bauarbeiten <b>kein Betrieb</b>. Details <a href="https://www.wienerlinien.at/baustellen">hier</a>.</p><p><img src="/v1/media/abc123.png" alt="Skizze"></p>',
  PREFIX,
)

/** A fake "provider" that translates only text outside tags, like HTML mode does. */
function translateTextNodes(html: string, dictionary: Record<string, string>): string {
  return html.replace(/>([^<]+)</g, (_match, text: string) => {
    let translated = text
    for (const [de, en] of Object.entries(dictionary)) {
      translated = translated.replace(de, en)
    }
    return `>${translated}<`
  })
}

const DICTIONARY = {
  'Wegen Bauarbeiten ': 'Due to construction work ',
  'kein Betrieb': 'no service',
  'Details ': 'Details ',
  hier: 'here',
}

describe('protectHtml', () => {
  it('never sends image markup or real link targets to the provider', () => {
    const protected_ = protectHtml(SOURCE)

    expect(protected_.text).not.toContain('<img')
    expect(protected_.text).not.toContain('/v1/media/abc123.png')
    expect(protected_.text).not.toContain('wienerlinien.at')
    expect(protected_.text).toContain('<span class="notranslate">[[img:0]]</span>')
    expect(protected_.text).toContain('<a href="#oeffi-link-0">hier</a>')
  })
})

describe('protectHtml with protected terms (station names)', () => {
  // Real: "Schottentor U" came back from the provider as "Bulkhead U" (2026-11-19).
  const STATIONS = buildProtectedTermPattern([
    'Schottentor',
    'Volkstheater',
    'Parlament, U Volkstheater',
    'Hof', // too short — never protected
  ])
  const HTML = sanitize(
    '<p><b>Ersatz:</b></p><ul><li>Schottentor U</li><li>Parlament, U Volkstheater</li></ul><p>Der Hof ist offen. <a href="https://example.org/Schottentor">Schottentor-Plan</a> Schottentorgasse</p>',
    PREFIX,
  )

  it('wraps whole station names in notranslate spans, longest first', () => {
    const { text } = protectHtml(HTML, STATIONS)

    expect(text).toContain('<li><span class="notranslate">Schottentor</span> U</li>')
    expect(text).toContain('<li><span class="notranslate">Parlament, U Volkstheater</span></li>')
    expect(text).not.toContain('Schottentorgasse</span>')
    expect(text).toContain('Der Hof ist')
  })

  it('never touches tag attributes', () => {
    const { text, linkOpenTags } = protectHtml(HTML, STATIONS)

    expect(linkOpenTags).toHaveLength(1)
    expect(linkOpenTags[0]).toContain('href="https://example.org/Schottentor"')
    expect(text).not.toContain('example.org')
  })

  it('restores to clean HTML without the wrapper spans', () => {
    const protected_ = protectHtml(HTML, STATIONS)
    const translated = protected_.text
      .replace('Ersatz:', 'Replacement:')
      .replace('Der Hof ist offen.', 'The yard is open.')
    const result = restoreTranslatedHtml(HTML, protected_, translated, PREFIX)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.html).not.toContain('notranslate')
    expect(result.html).toContain('<li>Schottentor U</li>')
    expect(result.html).toContain('<li>Parlament, U Volkstheater</li>')
  })

  it('has no pattern without usable terms', () => {
    expect(buildProtectedTermPattern([])).toBeNull()
    expect(buildProtectedTermPattern(['U1', ' '])).toBeNull()
  })

  it('escapes regex characters in names', () => {
    const pattern = buildProtectedTermPattern(['St. Marx (Bhf)'])
    expect(protectHtml('<p>Bei St. Marx (Bhf) halten</p>', pattern).text).toBe(
      '<p>Bei <span class="notranslate">St. Marx (Bhf)</span> halten</p>',
    )
    expect(protectHtml('<p>St X Marx (Bhf)</p>', pattern).text).toBe('<p>St X Marx (Bhf)</p>')
  })
})

describe('restoreTranslatedHtml', () => {
  it('keeps links as links and local images intact, and translates the text', () => {
    const protected_ = protectHtml(SOURCE)
    const result = restoreTranslatedHtml(
      SOURCE,
      protected_,
      translateTextNodes(protected_.text, DICTIONARY),
      PREFIX,
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.html).toContain('<b>no service</b>')
    expect(result.html).toContain(
      '<a href="https://www.wienerlinien.at/baustellen" rel="noopener noreferrer nofollow" target="_blank">here</a>',
    )
    expect(result.html).toContain('<img src="/v1/media/abc123.png" alt="Skizze" />')
    expect(result.html).not.toContain('notranslate')
    // The English plain text comes from the final sanitized HTML, so the two stay in sync.
    expect(toPlainText(result.html)).toBe('Due to construction work no service. Details here.')
  })

  it('removes script and unsafe markup injected by the provider', () => {
    const protected_ = protectHtml(SOURCE)
    const hostile = `${translateTextNodes(protected_.text, DICTIONARY)}<script>alert(1)</script><p onclick="x()">x</p><iframe src="https://evil.example"></iframe>`
    const result = restoreTranslatedHtml(SOURCE, protected_, hostile, PREFIX)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.html).not.toMatch(/script|onclick|iframe|alert/)
  })

  it('rejects a provider-introduced link, even a javascript: one', () => {
    const protected_ = protectHtml(SOURCE)
    const result = restoreTranslatedHtml(
      SOURCE,
      protected_,
      `${protected_.text}<a href="javascript:alert(1)">click</a>`,
      PREFIX,
    )
    expect(result).toEqual({ ok: false, reason: 'translation introduced links' })
  })

  it('rejects a provider-introduced image', () => {
    const protected_ = protectHtml(SOURCE)
    const result = restoreTranslatedHtml(
      SOURCE,
      protected_,
      `${protected_.text}<img src="https://evil.example/x.png">`,
      PREFIX,
    )
    expect(result.ok).toBe(false)
  })

  it('rejects a missing, duplicated or unknown image placeholder', () => {
    const protected_ = protectHtml(SOURCE)
    const missing = protected_.text.replace('[[img:0]]', '')
    const duplicated = protected_.text.replace('[[img:0]]', '[[img:0]][[img:0]]')
    const unknown = protected_.text.replace('[[img:0]]', '[[img:7]]')
    for (const translated of [missing, duplicated, unknown]) {
      expect(restoreTranslatedHtml(SOURCE, protected_, translated, PREFIX)).toEqual({
        ok: false,
        reason: 'image placeholders missing, duplicated or unknown',
      })
    }
  })

  it('tolerates whitespace the provider adds inside a placeholder', () => {
    const protected_ = protectHtml(SOURCE)
    const spaced = protected_.text.replace('[[img:0]]', '[[ img: 0 ]]')
    expect(restoreTranslatedHtml(SOURCE, protected_, spaced, PREFIX).ok).toBe(true)
  })

  it('rejects a dropped link marker', () => {
    const protected_ = protectHtml(SOURCE)
    const dropped = protected_.text.replace('<a href="#oeffi-link-0">hier</a>', 'here')
    expect(restoreTranslatedHtml(SOURCE, protected_, dropped, PREFIX)).toEqual({
      ok: false,
      reason: 'link markers missing, duplicated or unknown',
    })
  })

  it('rejects an output without any text', () => {
    const protected_ = protectHtml('<p>Kein Betrieb</p>')
    expect(restoreTranslatedHtml('<p>Kein Betrieb</p>', protected_, '<p></p>', PREFIX)).toEqual({
      ok: false,
      reason: 'translation lost all text',
    })
  })
})

describe('sanitizeHumanTranslationHtml', () => {
  it('sanitizes a human replacement and keeps the same structure rule', () => {
    const ok = sanitizeHumanTranslationHtml(
      SOURCE,
      '<p>Construction: <b>no service</b>. <a href="https://www.wienerlinien.at/baustellen">Details</a><script>x</script></p><img src="/v1/media/abc123.png" alt="Sketch">',
      PREFIX,
    )
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.html).not.toContain('script')

    expect(sanitizeHumanTranslationHtml(SOURCE, '<p>no link, no image</p>', PREFIX).ok).toBe(false)
  })
})

describe('validateTranslatedText', () => {
  it('trims and accepts a normal translation', () => {
    expect(validateTranslatedText('U1: Verspätungen', '  U1: Delays \n')).toEqual({
      ok: true,
      text: 'U1: Delays',
    })
  })

  it('rejects empty, control-character and runaway outputs', () => {
    expect(validateTranslatedText('Züge halten', '   ').ok).toBe(false)
    expect(validateTranslatedText('Züge halten', 'Trains\u0007stop').ok).toBe(false)
    expect(validateTranslatedText('Kurz', 'x'.repeat(100)).ok).toBe(false)
  })
})

describe('protectPlainText / restoreTranslatedPlainText (titles, history texts)', () => {
  // Real: "U6: Neue Donau, kein Halt Richtung Floridsdorf" came back as
  // "U6: New Danube, no stop towards Floridsdorf" (2026-11-30).
  const STATIONS = buildProtectedTermPattern(['Neue Donau', 'Floridsdorf', 'Hof'])
  const TITLE = 'U6: Neue Donau, kein Halt Richtung Floridsdorf'

  it('wraps whole station names, escapes the rest and keeps line breaks', () => {
    expect(protectPlainText(TITLE, STATIONS)).toEqual({
      html: 'U6: <span class="notranslate">Neue Donau</span>, kein Halt Richtung <span class="notranslate">Floridsdorf</span>',
      terms: ['Neue Donau', 'Floridsdorf'],
    })
    expect(protectPlainText('A & B <c>\nNeue Donau', STATIONS)?.html).toBe(
      'A &amp; B &lt;c&gt;<br><span class="notranslate">Neue Donau</span>',
    )
  })

  it('leaves texts without a station name to plain-text mode', () => {
    expect(protectPlainText('U6: Verspätungen', STATIONS)).toBeNull()
    expect(protectPlainText('Neue Donaubrücke', STATIONS)).toBeNull()
    expect(protectPlainText('U6: Neue Donau', null)).toBeNull()
  })

  it('restores plain text without wrappers, tags or entities', () => {
    const protected_ = protectPlainText(TITLE, STATIONS)!
    const result = restoreTranslatedPlainText(
      TITLE,
      protected_,
      'U6: <span class="notranslate">Neue Donau</span> , no stop towards <span class="notranslate">Floridsdorf</span> .',
    )
    expect(result).toEqual({ ok: true, text: 'U6: Neue Donau, no stop towards Floridsdorf.' })

    const source = 'A & B <c>\nNeue Donau'
    expect(
      restoreTranslatedPlainText(
        source,
        protectPlainText(source, STATIONS)!,
        'A &amp; B &lt;c&gt;<br><span class="notranslate">Neue Donau</span> <b>x</b>',
      ),
    ).toEqual({ ok: true, text: 'A & B <c>\nNeue Donau x' })
  })

  it('rejects an answer whose station names did not come back verbatim', () => {
    const protected_ = protectPlainText(TITLE, STATIONS)!
    expect(
      restoreTranslatedPlainText(
        TITLE,
        protected_,
        'U6: <span class="notranslate">New Danube</span>, no stop towards <span class="notranslate">Floridsdorf</span>',
      ),
    ).toEqual({ ok: false, reason: 'protected term changed' })
    expect(
      restoreTranslatedPlainText(TITLE, protected_, 'U6: no stop towards Floridsdorf').ok,
    ).toBe(false)
    expect(
      restoreTranslatedPlainText(
        TITLE,
        protected_,
        'U6: Neue Donau, no stop towards Floridsdorf (Floridsdorf)',
      ),
    ).toEqual({ ok: false, reason: 'protected term changed' })
  })

  it('accepts a kept name the provider glued to its neighbour', () => {
    const protected_ = protectPlainText(TITLE, STATIONS)!
    expect(
      restoreTranslatedPlainText(TITLE, protected_, 'U6Neue Donau, no stop towards Floridsdorf').ok,
    ).toBe(true)
  })

  it('accepts a translated unprotected word that contains a station name', () => {
    const source = 'Neue Donau: Neue Donaubrücke gesperrt'
    const protected_ = protectPlainText(source, STATIONS)!
    expect(protected_.terms).toEqual(['Neue Donau'])
    expect(
      restoreTranslatedPlainText(
        source,
        protected_,
        '<span class="notranslate">Neue Donau</span>: New Danube Bridge closed',
      ),
    ).toEqual({ ok: true, text: 'Neue Donau: New Danube Bridge closed' })
  })

  it('counts a station name inside a longer one the same way on both sides', () => {
    const pattern = buildProtectedTermPattern(['Volkstheater', 'Parlament, U Volkstheater'])
    const source = 'Parlament, U Volkstheater gesperrt, Volkstheater offen'
    const protected_ = protectPlainText(source, pattern)!
    expect(protected_.terms).toEqual(['Parlament, U Volkstheater', 'Volkstheater'])
    expect(
      restoreTranslatedPlainText(
        source,
        protected_,
        '<span class="notranslate">Parlament, U Volkstheater</span> closed, <span class="notranslate">Volkstheater</span> open',
      ).ok,
    ).toBe(true)
  })

  it('rejects markup that only appears after decoding escaped tags', () => {
    const protected_ = protectPlainText('Neue Donau gesperrt', STATIONS)!
    expect(
      restoreTranslatedPlainText(
        'Neue Donau gesperrt',
        protected_,
        '<span class="notranslate">Neue Donau</span> closed&lt;br&gt;&lt;script&gt;x&lt;/script&gt;',
      ),
    ).toEqual({ ok: false, reason: 'translation introduced markup' })
  })

  it('still rejects an empty answer', () => {
    const protected_ = protectPlainText('Neue Donau', STATIONS)!
    expect(
      restoreTranslatedPlainText('Neue Donau', protected_, '<span class="notranslate"></span>').ok,
    ).toBe(false)
  })
})

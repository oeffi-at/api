// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { computeSourceHash } from './domain/source-hash.js'
import {
  checkRetranslatable,
  isRetranslationUnchanged,
  planAdminChange,
} from './translation-admin.js'
import { resolveCacheEntry } from './translation-cache-repository.js'
import type { TranslationCacheRow } from './translation-cache-repository.js'

function row(overrides: Partial<TranslationCacheRow> = {}): TranslationCacheRow {
  const source = overrides.source_text ?? 'Züge halten'
  return {
    id: 1,
    translation_provider: 'azure-ai-translator',
    policy_version: 1,
    source_language: 'de',
    target_language: 'en',
    format: 'text',
    source_hash: computeSourceHash(source),
    source_text: source,
    translated_text: 'Trains stop',
    machine_translated_text: 'Trains stop',
    review_status: 'machine',
    quality_status: 'active',
    quality_note: null,
    source_char_count: source.length,
    generated_at: new Date('2026-09-27T10:00:00Z'),
    reviewed_at: null,
    quality_changed_at: null,
    created_at: new Date('2026-09-27T10:00:00Z'),
    updated_at: new Date('2026-09-27T10:00:00Z'),
    ...overrides,
  }
}

describe('planAdminChange', () => {
  it('suppress/flag/activate only touch the quality axis', () => {
    expect(planAdminChange(row(), { kind: 'suppress', note: 'wrong line' }, null)).toEqual({
      ok: true,
      change: { quality_status: 'suppressed', quality_note: 'wrong line' },
    })
    expect(planAdminChange(row(), { kind: 'flag', note: null }, null)).toEqual({
      ok: true,
      change: { quality_status: 'flagged', quality_note: null },
    })
    expect(planAdminChange(row(), { kind: 'activate' }, null)).toEqual({
      ok: true,
      change: { quality_status: 'active', quality_note: null },
    })
  })

  it('a replacement makes the row human_edited and keeps the machine text', () => {
    const plan = planAdminChange(row(), { kind: 'replace', text: 'Trains are stopping' }, null)
    expect(plan).toEqual({
      ok: true,
      change: { translated_text: 'Trains are stopping', review_status: 'human_edited' },
    })
  })

  it('refuses to relabel a human edit via set-review, and revert restores the machine text', () => {
    const edited = row({ review_status: 'human_edited', translated_text: 'Edited' })
    expect(planAdminChange(edited, { kind: 'set-review', status: 'human_reviewed' }, null).ok).toBe(
      false,
    )
    expect(planAdminChange(edited, { kind: 'revert' }, null)).toEqual({
      ok: true,
      change: { translated_text: 'Trains stop', review_status: 'machine' },
    })
  })

  it('sanitizes an html replacement and rejects one that drops a link', () => {
    const html = row({
      format: 'html',
      source_text:
        '<p>Siehe <a href="https://www.wienerlinien.at/x" rel="noopener noreferrer nofollow" target="_blank">hier</a></p>',
    })
    const ok = planAdminChange(
      html,
      {
        kind: 'replace',
        text: '<p>See <a href="https://www.wienerlinien.at/x">here</a><script>x</script></p>',
      },
      '/v1/media/',
    )
    expect(ok.ok && ok.change.translated_text).not.toContain('script')
    expect(
      planAdminChange(html, { kind: 'replace', text: '<p>See here</p>' }, '/v1/media/').ok,
    ).toBe(false)
  })
})

describe('resolveCacheEntry', () => {
  it('prefers a human edit over a newer-policy machine row', () => {
    const human = row({ id: 1, review_status: 'human_edited', translated_text: 'Human' })
    const machine = row({ id: 2, policy_version: 2, translated_text: 'Machine v2' })
    const resolved = resolveCacheEntry([machine, human])
    expect(resolved.status === 'available' && resolved.row.translated_text).toBe('Human')
  })

  it('serves nothing when the authoritative row is suppressed — no fallback to an older row', () => {
    const suppressed = row({ id: 2, policy_version: 2, quality_status: 'suppressed' })
    const older = row({ id: 1, policy_version: 1 })
    expect(resolveCacheEntry([older, suppressed])).toEqual({ status: 'suppressed' })
  })

  it('serves a flagged row (still under review)', () => {
    expect(resolveCacheEntry([row({ quality_status: 'flagged' })]).status).toBe('available')
  })

  it('reports missing for no rows', () => {
    expect(resolveCacheEntry(undefined)).toEqual({ status: 'missing' })
  })
})

describe('checkRetranslatable', () => {
  it('allows machine and human_reviewed rows', () => {
    expect(checkRetranslatable(row(), null)).toEqual({ ok: true })
    expect(checkRetranslatable(row({ review_status: 'human_reviewed' }), null)).toEqual({
      ok: true,
    })
  })

  it('never throws away a person’s text', () => {
    const result = checkRetranslatable(row({ review_status: 'human_edited' }), null)
    expect(result.ok).toBe(false)
    expect(!result.ok && result.reason).toContain('revert')
  })

  it('refuses when another row already holds the target cache key', () => {
    const result = checkRetranslatable(row(), 7)
    expect(result.ok).toBe(false)
    expect(!result.ok && result.reason).toContain('translation 7')
  })
})

describe('isRetranslationUnchanged', () => {
  const current = { translationProvider: 'azure-ai-translator', policyVersion: 2 }

  it('skips an identical result under the current provider and policy', () => {
    expect(isRetranslationUnchanged(row({ policy_version: 2 }), 'Trains stop', current)).toBe(true)
  })

  it('writes an identical machine result from an older policy (records the new policy)', () => {
    expect(isRetranslationUnchanged(row({ policy_version: 1 }), 'Trains stop', current)).toBe(false)
  })

  it('keeps a reviewed row whose text would come out identical', () => {
    const reviewed = row({ policy_version: 1, review_status: 'human_reviewed' })
    expect(isRetranslationUnchanged(reviewed, 'Trains stop', current)).toBe(true)
  })

  it('writes a different text', () => {
    expect(isRetranslationUnchanged(row({ policy_version: 2 }), 'Trains halt', current)).toBe(false)
  })
})

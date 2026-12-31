// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { hashQuery, versionedKey } from './cache-key.js'

describe('versionedKey', () => {
  it('puts the namespace version into the key, so a bump orphans every old entry', () => {
    expect(versionedKey('disruptions', '7', 'list:abc')).toBe('v7:disruptions:list:abc')
    expect(versionedKey('disruptions', '8', 'list:abc')).not.toBe(
      versionedKey('disruptions', '7', 'list:abc'),
    )
  })
})

describe('hashQuery', () => {
  // ADR-0035: `lifecycle` is judged against the request time; the only
  // accepted lag is the cache TTL, never a response served for the other value.
  it('keeps lifecycle=current and lifecycle=ended apart', () => {
    expect(hashQuery({ status: 'all', lifecycle: 'current' })).not.toBe(
      hashQuery({ status: 'all', lifecycle: 'ended' }),
    )
    expect(hashQuery({ status: 'all', lifecycle: 'ended' })).not.toBe(hashQuery({ status: 'all' }))
  })

  it('keeps the display-state lifecycle filters apart', () => {
    expect(hashQuery({ status: 'all', lifecycle: ['planned'] })).not.toBe(
      hashQuery({ status: 'all', lifecycle: ['active'] }),
    )
    expect(hashQuery({ status: 'all', lifecycle: ['active', 'planned'] })).not.toBe(
      hashQuery({ status: 'all', lifecycle: ['planned', 'ended'] }),
    )
  })

  it('is order-independent — the same filters share one entry', () => {
    expect(hashQuery({ status: 'active', kind: 'elevator' })).toBe(
      hashQuery({ kind: 'elevator', status: 'active' }),
    )
  })

  it('ignores undefined values, so an omitted parameter is not its own entry', () => {
    expect(hashQuery({ status: 'active', kind: undefined })).toBe(hashQuery({ status: 'active' }))
  })

  it('separates genuinely different filters', () => {
    expect(hashQuery({ status: 'active' })).not.toBe(hashQuery({ status: 'deleted' }))
    expect(hashQuery({ page: 1 })).not.toBe(hashQuery({ page: 2 }))
  })

  it('does not confuse a numeric value with its string form', () => {
    expect(hashQuery({ category_id: 1 })).not.toBe(hashQuery({ category_id: '1' }))
  })

  it('keeps array values distinct by content and order', () => {
    expect(hashQuery({ line_ids: [1, 2] })).not.toBe(hashQuery({ line_ids: [2, 1] }))
    expect(hashQuery({ line_ids: [1, 2] })).toBe(hashQuery({ line_ids: [1, 2] }))
  })

  it('stays short enough to keep keys readable', () => {
    expect(hashQuery({ status: 'active' })).toHaveLength(16)
  })
})

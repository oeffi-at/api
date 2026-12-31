// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { OPERATIONS, TAGS } from './operations.js'

const document = JSON.parse(
  readFileSync(new URL('../../../openapi/openapi.json', import.meta.url), 'utf-8'),
) as {
  tags: Array<{ name: string }>
  paths: Record<
    string,
    Record<string, { operationId?: string; tags?: string[]; deprecated?: boolean }>
  >
}

describe('OpenAPI operations (ADR-0054, S5)', () => {
  const operations = Object.entries(document.paths).flatMap(([path, item]) =>
    Object.entries(item).map(([method, op]) => ({ key: `${method.toUpperCase()} ${path}`, op })),
  )

  it('gives every operation a unique operationId and one known tag', () => {
    const ids = operations.map(({ op }) => op.operationId)
    expect(ids.every(Boolean)).toBe(true)
    expect(new Set(ids).size).toBe(ids.length)
    const tagNames = TAGS.map((t) => t.name as string)
    for (const { key, op } of operations) {
      expect(op.tags, key).toHaveLength(1)
      expect(tagNames, key).toContain(op.tags![0])
    }
    expect(document.tags.map((t) => t.name)).toEqual(tagNames)
  })

  it('has no stale table entries', () => {
    const keys = new Set(operations.map(({ key }) => key))
    expect(Object.keys(OPERATIONS).filter((key) => !keys.has(key))).toEqual([])
  })

  it('marks exactly the /v1/monitor aliases as deprecated', () => {
    const deprecated = operations.filter(({ op }) => op.deprecated).map(({ key }) => key)
    expect(deprecated.every((key) => key.includes('/v1/monitor/'))).toBe(true)
    expect(deprecated).toHaveLength(6)
  })
})

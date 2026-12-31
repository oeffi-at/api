// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest'

import { computeDescriptionOrigins, isEligibleOrigin } from './text-origins.js'
import type { VersionTextRow } from './text-origins.js'

const T0 = new Date('2026-09-01T00:00:00Z')
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000)

function version(
  id: number,
  versionNo: number,
  minutes: number,
  description: string,
): VersionTextRow {
  return { id, versionNo, validFrom: at(minutes), description }
}

describe('computeDescriptionOrigins', () => {
  it('keeps the origin across pure time/status refreshes', () => {
    const origins = computeDescriptionOrigins([
      version(10, 1, 0, 'A'),
      version(11, 2, 5, 'A'),
      version(12, 3, 10, 'A'),
    ])
    expect(origins.get('12')?.versionId).toBe(10)
    expect(origins.get('11')?.versionId).toBe(10)
  })

  it('starts a new origin at a real text change, and again at A -> B -> A', () => {
    const origins = computeDescriptionOrigins([
      version(10, 1, 0, 'A'),
      version(11, 2, 5, 'B'),
      version(12, 3, 10, 'B'),
      version(13, 4, 15, 'A'),
    ])
    expect(origins.get('11')?.versionId).toBe(11)
    expect(origins.get('12')?.versionId).toBe(11)
    expect(origins.get('13')?.versionId).toBe(13)
  })

  it('orders by version_no, not input order', () => {
    const origins = computeDescriptionOrigins([version(11, 2, 5, 'A'), version(10, 1, 0, 'A')])
    expect(origins.get('11')?.versionId).toBe(10)
  })
})

describe('isEligibleOrigin', () => {
  const watermark = { firstEligibleVersionId: 100, activatedAt: at(60) }

  it('is never eligible without an activation watermark', () => {
    expect(isEligibleOrigin({ versionId: 500, validFrom: at(120) }, null)).toBe(false)
  })

  it('requires both a post-activation id and a post-activation timestamp', () => {
    expect(isEligibleOrigin({ versionId: 100, validFrom: at(60) }, watermark)).toBe(true)
    expect(isEligibleOrigin({ versionId: 99, validFrom: at(120) }, watermark)).toBe(false)
    // A new row carrying a historical timestamp (legacy re-import, rewind repair).
    expect(isEligibleOrigin({ versionId: 500, validFrom: at(0) }, watermark)).toBe(false)
  })
})

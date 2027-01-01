// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

/**
 * Guard for ADR-0057, Task 4d: `monitor_stations` holds stations of all of
 * Austria once the MVO register is imported. Every single read must be
 * limited to a region with `stationInRegion()` (with or without a region) in its own query, otherwise
 * the Vienna pages show stations of other regions. A read that is
 * deliberately unlimited carries a `region-guard: <reason>` comment on the
 * line directly above it.
 */

const READ_PATTERN =
  /selectFrom\('monitor_stations\b|Join\('monitor_stations\b|\bjoin\s+monitor_stations\b|\bfrom\s+monitor_stations\b/gi
const MARKER = /(\/\/|--) region-guard: \S/

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

function sourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) {
      if (entry === 'migrations' || entry === 'fixtures') continue
      files.push(...sourceFiles(full))
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) {
      files.push(full)
    }
  }
  return files
}

/**
 * The query a read belongs to: a Kysely chain ends at its `execute…()`, a raw
 * SQL template at its closing backtick.
 */
function queryAt(text: string, index: number, raw: boolean): string {
  const ends = [
    raw ? text.indexOf('`', index) : text.indexOf('.execute', index),
    // A chain that is returned unexecuted ends with its statement; never
    // borrow the filter of a later query.
    text.indexOf('\n\n', index),
    text.slice(index + 1).search(/selectFrom\(|\bfunction\b/) + index + 1,
  ].filter((end) => end > index)
  return text.slice(index, ends.length > 0 ? Math.min(...ends) : undefined)
}

export function unguardedReads(text: string): number[] {
  const lines = text.split('\n')
  const result: number[] = []
  for (const match of text.matchAll(READ_PATTERN)) {
    const lineNo = text.slice(0, match.index).split('\n').length
    if (MARKER.test(lines[lineNo - 2] ?? '')) continue
    const raw = !match[0].includes("'")
    if (queryAt(text, match.index, raw).includes('stationInRegion(')) continue
    result.push(lineNo)
  }
  return result
}

describe('region guard for monitor_stations (ADR-0057)', () => {
  it('limits every read to a region, except the marked ones', () => {
    const offenders: string[] = []
    for (const file of sourceFiles(path.join(repoRoot, 'src'))) {
      for (const line of unguardedReads(readFileSync(file, 'utf-8'))) {
        offenders.push(`${path.relative(repoRoot, file)}:${line}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('judges each query on its own, not the file as a whole', () => {
    const text = [
      "db.selectFrom('monitor_stations').select('id').execute()",
      "db.selectFrom('monitor_stations').where(stationInRegion()).execute()",
      '// region-guard: nur Anzeige',
      "db.selectFrom('monitor_stations').select('name').execute()",
      'sql`select 1 from x inner join monitor_stations on true`',
      "db.selectFrom('monitor_stations as ms').select('ms.id').execute()",
      'sql`SELECT id FROM monitor_stations`',
      "const q = () => db.selectFrom('monitor_stations').select('id')",
      '',
      "db.selectFrom('monitor_stations').where(stationInRegion()).execute()",
    ].join('\n')
    expect(unguardedReads(text)).toEqual([1, 5, 6, 7, 8])
  })
})

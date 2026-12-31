// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Runs one of the existing maintenance CLIs as a child process, with the
 * terminal handed over (stdio `inherit`) so its own interactive assistant,
 * dry-run output and JA confirmation work unchanged. oeffi-cli never
 * reimplements what those tools write.
 *
 * Resolved next to this file: `.js` under `dist/` in production, `.ts`
 * under tsx locally — `process.execArgv` carries tsx's loader flags into
 * the child in the latter case.
 */

const selfPath = fileURLToPath(import.meta.url)
const cliDir = path.resolve(path.dirname(selfPath), '..')
const extension = path.extname(selfPath)

export function toolPath(name: string): string {
  return path.join(cliDir, `${name}${extension}`)
}

/** Resolves to the child's exit code (`1` if it was killed by a signal). */
export function runTool(name: string, args: string[] = []): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...process.execArgv, toolPath(name), ...args], {
      stdio: 'inherit',
      env: process.env,
    })
    child.on('error', reject)
    child.on('exit', (code) => resolve(code ?? 1))
  })
}

// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('../../', import.meta.url))
const link = 'https://claude.ai/code/' + 'session_01Beispiel'
const dir = mkdtempSync(join(tmpdir(), 'session-link-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
writeFileSync(join(dir, 'mit.md'), `Text\n\n${link}\n`)
writeFileSync(join(dir, 'ohne.md'), 'Text\n\nhttps://claude.ai/code\n')

function runHook(tool_name: string, tool_input: Record<string, unknown>) {
  return spawnSync(process.execPath, [join(root, '.claude/hooks/block-session-links.mjs')], {
    input: JSON.stringify({ cwd: dir, tool_name, tool_input }),
  }).status
}

describe('Claude-Code-Hook gegen Session-Links', () => {
  it.each([
    `git commit -m "Titel" -m "Claude-Session: ${link}"`,
    `git -c user.name="Vorname Nachname" commit -m "${link}"`,
    `git commit -F - <<'EOF'\nTitel\n\n${link}\nEOF`,
    `gh pr create --title x --body "${link}"`,
    `curl -d '{"body":"${link.replaceAll('/', '\\/')}"}' https://example.org`,
    'git commit -F mit.md',
    'git commit -aF "mit.md"',
    'gh pr create --title x --body-file mit.md',
    'gh pr create --title x --body "$(cat mit.md)"',
    'gh api repos/a/b/pulls -F body=@mit.md',
    'gh api repos/a/b/pulls --input - < mit.md',
    'cat mit.md | gh pr create --title x -F -',
    'curl -d @mit.md https://example.org',
  ])('lehnt ab: %s', (command) => {
    expect(runHook('Bash', { command })).toBe(2)
  })

  it.each([
    'git commit -m "Titel"',
    'git commit -F ohne.md',
    'git add mit.md && git commit -m "Titel"',
    'gh pr create --title x --body-file fehlt.md',
    'curl https://claude.ai/code',
    `grep -r ${link} .`,
    'cat mit.md',
  ])('lässt durch: %s', (command) => {
    expect(runHook('Bash', { command })).toBe(0)
  })

  it('prüft den Text von Konnektor-Aufrufen', () => {
    expect(runHook('mcp__github__create_pull_request', { body: `Text ${link}` })).toBe(2)
    expect(runHook('mcp__github__create_pull_request', { body: 'Text' })).toBe(0)
  })
})

describe('Git-Hook commit-msg', () => {
  function commit(...args: string[]) {
    const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.org']
    const hooks = ['-c', `core.hooksPath=${join(root, '.githooks')}`, '-c', 'commit.gpgsign=false']
    return spawnSync('git', [...identity, ...hooks, 'commit', '-q', '--allow-empty', ...args], {
      cwd: dir,
    }).status
  }

  it('lehnt nur Nachrichten mit Session-Link ab', () => {
    spawnSync('git', ['init', '-q'], { cwd: dir })
    expect(commit('-m', 'Titel')).toBe(0)
    expect(commit('-m', 'Titel', '-m', link)).toBe(1)
    expect(commit('-F', 'mit.md')).toBe(1)
    expect(commit('-F', 'ohne.md')).toBe(0)
  })
})

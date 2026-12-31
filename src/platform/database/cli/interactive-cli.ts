// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { createInterface } from 'node:readline/promises'
import { pathToFileURL } from 'node:url'

export interface CliPrompt {
  ask(question: string): Promise<string>
}

export function shouldPromptInteractively(argv: string[]): boolean {
  return argv.length === 0 && Boolean(process.stdin.isTTY && process.stdout.isTTY)
}

export async function buildConfirmedArgs(
  build: (prompt: CliPrompt) => Promise<string[]>,
): Promise<string[]> {
  const readline = createInterface({ input: process.stdin, output: process.stdout })
  const prompt: CliPrompt = {
    ask: async (question) => (await readline.question(question)).trim(),
  }
  try {
    const argv = await build(prompt)
    process.stdout.write(`\nGeplante Aktion:\n${JSON.stringify(argv, null, 2)}\n`)
    if ((await prompt.ask('Mit JA verbindlich fortfahren: ')) !== 'JA') {
      throw new Error('Abgebrochen; keine Änderung ausgeführt')
    }
    return argv
  } finally {
    readline.close()
  }
}

// Hilfsmodul ohne eigene Funktion (issue #50): direkt gestartet nicht still
// enden, sondern auf den eigentlichen Einstieg verweisen.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stderr.write(
    'interactive-cli ist ein Hilfsmodul der Wartungs-CLIs und tut allein nichts.\n' +
      'Wartungsmenü: node dist/platform/database/cli/oeffi-cli.js (siehe docs/DEPLOYMENT.md)\n',
  )
  process.exitCode = 1
}

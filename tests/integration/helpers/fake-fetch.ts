// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * A minimal injectable `fetch` for integration tests: maps exact URLs to a
 * response factory (a factory, not a shared Response instance — each call
 * needs a fresh, unconsumed body stream). Throws for any unmapped URL so a
 * test's assumptions about what it does/doesn't expect to be fetched stay
 * explicit.
 */
export function fakeFetch(responses: Record<string, () => Response>): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0]) => {
    const url = input instanceof URL ? input.toString() : String(input)
    const factory = responses[url]
    if (!factory) {
      throw new Error(`fakeFetch: unexpected request to ${url}`)
    }
    return factory()
  }) as typeof fetch
}

export function jsonResponse(body: unknown, status = 200): () => Response {
  return () =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

export function xmlResponse(body: string, status = 200): () => Response {
  return () => new Response(body, { status, headers: { 'content-type': 'application/xml' } })
}

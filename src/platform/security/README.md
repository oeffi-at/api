# platform/security

`html-sanitizer.ts` — allowlist HTML sanitizer for feed-supplied
`description_html` (via `sanitize-html`, not a hand-rolled parser) plus a
regex-based `toPlainText()` for the plaintext `description` field.
Behavioral port of legacy's `HtmlSanitizer.php` (see `docs/ARCHITECTURE.md`
§5): same tag/attribute allowlist, same URL/scheme rules, same forced link
`rel`/`target`.

`rate-limiter.ts` — minimal in-memory, per-key sliding-window rate limiter.
`shared-rate-limiter.ts` — legt dasselbe Limit auf den seit ADR-0021
vorhandenen _optionalen_ Redis (`platform/cache/`) und fällt auf den
In-Memory-Limiter zurück, wenn keiner konfiguriert ist oder er nicht
antwortet; die Client-IP wird vor der Key-Bildung gehasht (ADR-0012 Punkt 3).
`client-ip.ts` — client IP extraction (forwarding headers only from a trusted
proxy, else the socket address) for rate-limiting/dedup
purposes only, never an authoritative identity. Both introduced for
POST /v1/disruptions/{id}/confirmations (ADR-0012), the API's first write
endpoint and first endpoint needing any abuse protection.

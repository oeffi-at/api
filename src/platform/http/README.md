# platform/http

`safe-http-client.ts` — SSRF-hardened `fetch` wrapper for all outbound HTTP
(Wiener Linien feeds, news media downloads): host allowlist re-checked on
every redirect hop, http/https only, hard byte cap, separate connect/total
timeouts, never throws (behavioral port of legacy's `SafeHttpClient.php`,
see `docs/ARCHITECTURE.md` §5).

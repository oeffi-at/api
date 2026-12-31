# providers/azure-translator

Azure AI Translator adapter implementing `TranslationProvider`
(`modules/translations/provider.ts`, see docs/adr/0034-machine-translation-enrichment.md).
Text Translation REST API v3.0, `POST /translate` with `from=de&to=en` and
`textType=plain|html`, batched.

- Called only by the translation job (`pnpm job:translate:disruptions`),
  never from a request path or the browser.
- All HTTP through `safeFetchWithOutcome` (`platform/http`): host allowlist
  = the configured endpoint's host, timeout `TRANSLATION_TIMEOUT_MS`, byte
  cap `HTTP_MAX_RESPONSE_BYTES`, **no retries** (a timed-out request may
  already have been processed and billed; the job retries in a later run).
- Responses are schema-validated (one result per input, target language
  `en`); anything else is `invalid_response`: nothing is stored and the
  job ends the run like an outage — a broken response says nothing about
  the individual texts, so none of them is recorded as failed.
- The subscription key lives only in a private field and is never logged
  or serialized.

`fixtures/` holds response samples written from the documented v3 format —
no real Azure response has been recorded yet.

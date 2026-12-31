# modules/translations

Provider- and domain-neutral building blocks for machine translation as
enrichment (ADR-0034):

- `provider.ts` — the `TranslationProvider` port (implemented by
  `providers/azure-translator`).
- `domain/source-hash.ts` — the translation source identity (NFC, LF,
  outer trim, sha256) — never `disruptions.content_hash`.
- `domain/html-protection.ts` — keeps images and link targets out of the
  provider's reach and re-sanitizes/validates the result.
- `domain/budget-planner.ts` — the hard per-run/per-day character budget,
  global dedup, batching.
- `translation-cache-repository.ts` — the global `translation_cache`, the
  eligibility watermark, failures and daily usage.
- `translation-admin.ts` — review/quality changes for the admin CLI, and whether a row may be retranslated
  (`pnpm db:translations`).

What counts as translatable disruption text, the job itself and the read
side live in `modules/disruptions/translation/`.

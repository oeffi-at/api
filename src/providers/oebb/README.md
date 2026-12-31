# providers/oebb

ÖBB `DisruptionProvider` adapter (see
docs/adr/0009-oebb-category-and-state-mapping.md). Fetches and parses the
public `unsereoebb.at` verkehrsmeldungen RSS/XML feed
(`oebb-client.ts`), maps it into the canonical
`RawFeedBatch`/`RawDisruptionFeedEntry` shape (`mapping.ts`), same split
as `providers/wiener-linien/`.

No related lines, stops, or elevator attributes — this feed only ever
produces `baustelle`/`streckeninfo` entries scoped to fixed categories
`-2`/`-3` (seeded by
`platform/database/migrations/20260816160000_oebb_provider_seed.ts`, not
upserted per import run like Wiener Linien's dynamic categories).
Bundesland tags travel in `providerMeta.states` (ADR-0009), not a
canonical column.

Run via `pnpm job:import:oebb` (`src/jobs/import-oebb.ts`).

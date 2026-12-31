# jobs

`pnpm job:import:wiener-linien` / `pnpm job:import:wiener-linien-news` — CLI
entrypoints for scheduled imports. Pure orchestration only: fetching,
validation, mapping, normalization, and persistence logic lives in their
owning modules, not here (see `docs/ARCHITECTURE.md` §3 point 4). Shared
step sequencing is `run-wiener-linien-import.ts`; each job is guarded by a
Postgres advisory lock (`platform/database/advisory-lock.ts`) against
overlapping runs.

`pnpm job:translate:disruptions` (`translate-disruptions.ts`) — optional
machine translation DE → EN of new disruption texts (ADR-0034), also run as
the last step of `run-frequent-imports.ts`. A no-op unless
`TRANSLATION_ENABLED=true` with a complete Azure configuration; the logic
lives in `modules/disruptions/translation/`.

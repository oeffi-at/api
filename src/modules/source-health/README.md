# modules/source-health

ImportRun/SourceStatus bookkeeping, called identically by every import job
(`docs/ARCHITECTURE.md` §6) — retention (`pruneOldImportRuns`) runs on the
same tested code path as every real import, unlike legacy's never-invoked
`purgeOlderThan()`. `import-run.ts` tracks per-run counters; `source-status.ts`
tracks per-source ok/stale/error state, consumed by `GET /v1/context`.

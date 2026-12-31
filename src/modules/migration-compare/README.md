# modules/migration-compare

Compares the legacy v2 and the new v1 disruption lists: normalizes both into a
shared shape (`comparable-disruption.ts`), matches them heuristically
(`matcher.ts`, title + minute-bucketed start time) and diffs matched pairs plus
aggregate counts (`diff.ts`). Used by `src/jobs/compare-with-legacy.ts`.

## Running it

Set `LEGACY_API_BASE` and `NEW_API_BASE` (`.env.example`), then run
`pnpm compare:legacy` repeatedly while both systems are up. Exit code `0` means
no field diffs and nothing unmatched. Because matching is heuristic, exit code
`1` with unmatched entries is expected: watch the trend of the numbers, not a
single run. So far it has only run against fixtures, never against real legacy
data.

## Expected differences

These legacy fields are not part of the v1 contract. They are never compared,
their absence is not a finding:

| Legacy field                | Why                                                                               |
| --------------------------- | --------------------------------------------------------------------------------- |
| `stations[]`, `locations[]` | `impacts` carries only `{line, precision}` (ADR-0005, ADR-0009)                   |
| `ids[]` (group members)     | no public concept of raw group membership                                         |
| `timestamp_deleted`         | no deletion timestamp in v1; `last_changed_at` is an approximation                |
| `category_id`               | v1 ids are independent of the legacy ones; the comparison uses the category title |

# modules/disruptions

Wiener-Linien-Vertical-Slice (Phase 2). `domain/` holds the pure, fixture-
tested fachliche rules (kind classification, dedup/grouping, content
hashing, deletion guard, location precision, slug generation, update
dedup — see `docs/ARCHITECTURE.md` §3 point 3). `provider.ts` defines the
`DisruptionProvider` capability consumed by `providers/wiener-linien`
(ADR-0002 point 2). `normalizer.ts`/`disruptions-repository.ts` do the
import-time normalize→persist pipeline; `disruptions-read-repository.ts`
serves `GET /v1/disruptions`.

Lifecycle (ADR-0035): every group member's own, unaggregated times and
presence live in `disruption_member_state` (1:1 with its external_reference).
`domain/member-lifecycle.ts` holds the one canonical rule — member end =
`resume ?? end` (never for elevators), group end only when every current
member has one — and the two-snapshot presence rule (present → pending →
absent, only on guard-accepted ticks). `aggregateGroupTimes()` stays display
and versioning data, never lifecycle evidence. The read side mirrors the rule
in SQL (`lifecycle-sql.ts`: `last_seen_at`, `effective_end_time`, the
`lifecycle` list filter).

Deletion guard: missing entries are split into identity-retired (ADR-0024),
expected-expired (every current member's own effective end already passed)
and guarded (`domain/expected-expiry.ts`), judged on the pre-tick member
state only. Only the guarded ones are subject to the ratio check, measured
against the baseline the feed still had to confirm (ADR-0022, Nachtrag
2026-09-27); after an accepted snapshot a guarded one ends once none of its
members is present any more.

Event identity (ADR-0037): Wiener Linien's `R<rbl>-<LineID>` names are slots,
reused by every new event at that stop. A known external id starts a new
Disruption (old reference retired, own slug and history) when its Disruption
is already `deleted`, or when it returns after a confirmed absence (presence
`absent`, i.e. two guard-accepted snapshots without it — outages never
count). It also does so when its new title names a different cause than its
own last content (`domain/event-cause.ts`, fine-grained causes, title before
description). Category, content age and a passed end time decide nothing.
Grouping keys are `v2:` and normalise only whitespace and `<`/`>` at line
edges; legacy keys are compared only among themselves and reported, never
treated as unknown (`db:backfill-grouping-key-v2`). Already mixed histories:
`db:report-contaminated-disruptions` (read-only) and
`db:rewind-contaminated-disruption --split-off` (moves the later versions
into a new Disruption, member timelines cut at the first foreign version).

Related disruptions (ADR-0040): the read side links disruptions of the same
kind that share a line, a recognised cause and time
(`domain/related-disruptions.ts`) — a display link in `related`, never a
merge. Slugs (ADR-0041): new Disruptions get `buildSlugBaseV2` (no repeated
line prefix or title date, numeric line order, Vienna start day); existing
public ids are never rewritten, the legacy migration stays on v1.

`translation/` — machine translation DE → EN as enrichment (ADR-0034):
which texts count as new (`text-origins.ts`), the translation run
(`translate-disruptions.ts`) and attaching stored translations on read
(`translations-read.ts`). Never writes the canonical disruption tables.

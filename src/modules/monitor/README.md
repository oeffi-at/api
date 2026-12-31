# modules/monitor

"Spätere Phasen" — Abfahrtsmonitor (commissioned 2026-08-17, WL-only).
`monitor-repository.ts` persists the stop directory imported by
`jobs/run-monitor-static-import.ts` (stations + platforms/RBLs, from three
real Wiener Linien Open Data CSVs — see
`docs/adr/0013-monitor-stop-identity.md`). Deliberately separate from
`modules/stops/` (Phase 5, module 3): different source, different stop
identity system, different purpose (RBL-keyed live departure lookup vs.
PostGIS map rendering) — see the ADR.

The live departure query itself (`GET /v1/monitor/stations/{id}/departures`,
`api/v1/monitor.route.ts`) is a stateless proxy to Wiener Linien's own
`ogd_realtime/monitor` endpoint — never cached/stored here, real-time data
goes stale in seconds.

`GET /v1/monitor/stations/{id}/disruptions` (same file) answers "which active
disruptions are actually relevant to this station" — line-wide messages plus
any message naming one of this station's own platforms (by RBL), excluding
messages that name a different specific stop (see
`docs/adr/0023-monitor-station-disruption-correlation.md`). It reuses the
canonical `/v1/disruptions` read path (`disruptions-read-repository.ts`) and
response shape (`disruptionSchema`/`toPublicDisruption`, exported from
`api/v1/disruptions.route.ts`) rather than adding a parallel one — the only
new piece is `DisruptionListFilter.relatedStopRbls`, an internal-only filter
never reachable through `/v1/disruptions`' own public query schema (ADR-0005).

`GET /v1/monitor/stations/{id}` returns the static station metadata and platform assignments from the database, without calling Wiener Linien. Clients can load it independently of live departures so station names, serving lines and route maps remain available during an upstream outage. The endpoint uses the reference-data cache TTL; the existing departures error contract is unchanged.

The route reader prefers an explicitly directed source pattern over a directionless
copy of the same `(LineID, PatternID)` when both contain the same physical stops
and visit counts. The 2026-09-19 U2 feed contains both representations, including
conflicting stop order around Donaumarina/Donaustadtbrücke. Treating the blank
Direction as a third direction incorrectly displayed both trips again as variants.
Directionless-only patterns and differing stop/visit sets remain visible; ambiguous
directed patterns cannot replace a usable directionless one. This read-side rule
also handles already imported rows without a destructive data cleanup.

Since ADR-0038 a remaining directionless pattern is never a direction of its own
when the line has directed data: it is returned in `unassigned_variants` (e.g.
the one-stop U3 pattern that used to appear as "Ottakring → Ottakring"). Only a
line without any directed data keeps one fallback direction `""` with
`directed: false`. Within a direction, exact duplicates (same ordered station
visits) are shown once with all `source_pattern_ids`. The primary variant is the
lowest PatternID, an observed convention with a mirror plausibility check
(`primary_basis`). Every other variant gets a `relation` (`short`/`branch`/
`other`) derived from the stop sequence only. All of this is display
normalisation at read time; `monitor_platforms` keeps every raw pattern row. The
static import logs, and on large changes reports in `import_runs.message`, how
many primaries changed (`line-route-drift.ts`). It never corrects them.

`GET /v1/context` exposes `monitor_realtime` separately from `monitor_static`.
Only actual upstream departure attempts update its success/failure timestamps;
cache hits and stations without platforms do not prove availability. Observations
older than two minutes (or missing observations) are exposed as `stale`/unknown.
This is passive monitoring of real traffic; context polling does not probe Wiener
Linien. Health persistence errors do not block departure responses.

# modules/stops

Statische Haltestellendaten (Phase 5, Modul 3 — siehe [ADR-0011](../../../docs/adr/0011-static-data-scope-and-map-endpoint.md)).

- `stops-repository.ts` — Persistenz (`stops`, `stop_lines`), PostGIS-nativ über `ST_GeomFromGeoJSON`.
- `stop-reconciliation.ts` — reine, datenbankfreie Identitätsauflösung eines eingehenden Imports gegen den Vor-Import-Snapshot. Trägt die Begründung für die Pass-Reihenfolge; die WFS-`OBJECTID` ist entgegen der ursprünglichen Annahme nicht stabil (siehe die Nachträge in ADR-0011).

Der Import selbst wird von `src/jobs/run-static-data-import.ts` orchestriert.

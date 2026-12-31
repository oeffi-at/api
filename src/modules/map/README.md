# modules/map

Phase 5, Modul 3 — siehe `docs/adr/0011-static-data-scope-and-map-endpoint.md`. `map-repository.ts` liest GeoJSON und die Revision aus PostgreSQL/PostGIS; `map-revision.ts` ist die einzige reine (datenbankfreie) Datei dieses Moduls — der Inhalts-Hash für `map_state.revision`, siehe ADR-0011 Nachtrag 4.

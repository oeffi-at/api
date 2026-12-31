# Project Guide

Stabiler Einstiegspunkt in `oeffi-api`: Projektzweck, Repository-Rollen, dauerhafte Regeln und welche Datei welche Information verbindlich festhält. Details stehen in den verlinkten Dokumenten und werden hier bewusst nicht wiederholt.

## 1. Projektzweck

`oeffi-api` ist das produktive Backend und die API für [öffi.at](https://öffi.at).

- **Modularer Monolith** — eine Anwendung, ein Deployment, fachlich getrennte Module (`src/modules/*`), Provider-Adapter (`src/providers/*`), Infrastruktur (`src/platform/*`), CLI-Jobs (`src/jobs/*`) und die öffentliche API (`src/api/v1/*`).
- **Mehrere Datenprovider** — Wiener Linien (Störungen, News, statisches Netz, Abfahrtsmonitor), ÖBB (Störungen), GeoSphere (Wetter).
- **Gemeinsames kanonisches Modell** — alle Provider werden in ein provider-unabhängiges internes Modell übersetzt; Störungen aller Anbieter laufen über dieselben Endpunkte.
- **Öffentliche API `/v1`** — beschrieben durch `openapi/openapi.json`, das aus dem Code erzeugt wird.
- **OpenAPI ist der Vertrag mit dem Frontend** — das Frontend generiert seine Typen daraus.

## 2. Repositories

| Repository     | Rolle                                                                                                                                                                               |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `oeffi-at/api` | Backend/API. Primäres Repository dieser Datei.                                                                                                                                      |
| `oeffi-at/web` | SvelteKit-/Svelte-Frontend, eigenes Repository. Konsumiert die API über aus `openapi/openapi.json` generierte Typen. Änderungen dort nur bei einem ausdrücklichen Frontend-Auftrag. |

Beide lösen ein älteres System (PHP, MySQL) ab. Es ist nicht öffentlich; Kommentare und ADRs nennen es „Vorgängersystem“ oder „Legacy“.

## 3. Technische Basis

- Node.js 24 (`.nvmrc`, `engines` in `package.json`), TypeScript mit `strict`
- Hono mit `@hono/zod-openapi` (Routen, Validierung und OpenAPI-Erzeugung aus einer Quelle)
- PostgreSQL mit PostGIS, Zugriff über Kysely ([ADR-0001](./adr/0001-database-access-library.md)), handgeschriebene Migrationen
- pnpm, Vitest, ESLint, Prettier, pino (strukturierte JSON-Logs)
- Redis optional als Cache/geteilter Rate-Limit-Store ([ADR-0021](./adr/0021-optionaler-redis-cache.md)) — ohne `REDIS_URL` verhält sich die API unverändert
- Ein Node-Prozess für die API, Importe als eigenständige, regelmäßig gestartete CLI-Jobs, Releases als versionierte GitHub-Release-Artefakte; Betrieb mit und ohne Docker: [DEPLOYMENT.md](./DEPLOYMENT.md)

## 4. Dauerhafte Architektur-Invarianten

Kurzfassung; Begründungen und Details in [ARCHITECTURE.md](./ARCHITECTURE.md) und den [ADRs](./adr/).

- **Provider-unabhängiges kanonisches Modell.** Adapter übersetzen externe Daten; Provider und Betreiber werden über Felder und Filter unterschieden, nicht über getrennte APIs ([ADR-0005](./adr/0005-unified-disruptions-endpoint.md)).
- **Kleine Provider-Capabilities** (`DisruptionProvider`, `StaticTransitDataProvider`, `WeatherProvider`, …), definiert im konsumierenden Modul; ein Provider implementiert nur, was seine Quelle kann ([ADR-0002](./adr/0002-module-boundaries.md)).
- **Provider-spezifische Daten dominieren Kern und API nicht.** Rohfelder erreichen weder Controller noch öffentlichen Vertrag direkt; `provider_meta` ist kein Vertragsbestandteil.
- **API-DTOs und interne Domainmodelle bleiben getrennt** (Übersetzung in `src/api/`).
- **OpenAPI ist der öffentliche Contract.** `openapi/openapi.json` wird aus dem Code erzeugt und in CI auf Drift geprüft.
- **Ausgehende HTTP-Kommunikation** nur über `src/platform/http/safe-http-client.ts` (SSRF-Schutz, Timeouts, Größenlimit, begrenzte Retries — [ADR-0019](./adr/0019-bounded-http-retries.md)).
- **Externes HTML wird sanitisiert** (`src/platform/security/`), nie ungeprüft ausgegeben.
- **Importe sind idempotent und fehlertolerant**: Schema-Validierung, Plausibilitätsprüfung, Deletion Guard, Transaktionen, Content-Hash-Vergleich statt Duplikaten, sichtbarer Quellenstatus. Eine leere oder fehlerhafte Quelle darf bestehende Daten nicht unkontrolliert beenden oder löschen.
- **Keine Secrets in Code oder Logs**; Secrets nur über Umgebungsvariablen. Logs ohne unnötige personenbezogene Daten.
- **Datenschutz**: kein Tracking, keine gespeicherten vollständigen IP-Adressen ([ADR-0012](./adr/0012-disruption-confirmations-policy.md)), CORS-Allowlist statt Wildcard.
- **Keine unnötigen Third-Party-Requests im Frontend**: Karten-, Wetter- und Mediendaten liefert die eigene API.
- **Redis bleibt optional** — nie Voraussetzung für korrektes Verhalten.
- **Maschinelle Übersetzung ist nur Enrichment** ([ADR-0034](./adr/0034-machine-translation-enrichment.md)).
  - Das deutsche Original bleibt kanonisch und unverändert.
  - Übersetzt werden nur Texte ab der Aktivierung, ohne historischen Backfill.
  - Es gibt keinen Translator-Aufruf im Request-Pfad.
  - Eine Übersetzung wird nur ausgeliefert, wenn sie exakt zum aktuell gezeigten deutschen Text gehört.

## 5. Backend-/Frontend-Vertragsänderungen

Betrifft eine Änderung Backend **und** Frontend:

1. Backend/API zuerst umsetzen.
2. OpenAPI-Vertrag finalisieren (`pnpm openapi:generate`, committen).
3. Backend separat testen und reviewen (eigener PR).
4. Danach ein eigener Auftrag und PR im Frontend-Repository `oeffi-at/web`.
5. Das Frontend richtet sich nach dem tatsächlich implementierten, finalen API-Vertrag.

Vertragsänderungen möglichst additiv gestalten. Bei einer Vertragsänderung gehören die neu erzeugte `openapi/openapi.json`, bei Bedarf eine ADR und ein ROADMAP-Update in denselben PR. Keine ungefragten Cross-Repo-Großänderungen.

## 6. Datenbank und Migrationen

- Migrationen liegen unter `src/platform/database/migrations/` und werden nur angehängt: bereits ausgerollte Migrationen werden inhaltlich nicht mehr geändert, Korrekturen kommen als neue Migration.
- Bestehende Produktionsdaten werden nicht ungefragt verändert oder nachträglich befüllt. Destruktive Operationen und Backfills brauchen einen ausdrücklich beauftragten Scope.
- Wartungs-CLIs (`src/platform/database/cli/`) sind standardmäßig ein Dry-Run und schreiben erst mit `--force` bzw. nach expliziter Bestätigung — neue CLIs folgen dieser Konvention.
- Historische Störungen werden nicht pauschal gelöscht; Caches müssen vollständig neu erzeugbar sein.

## 7. Tests und Checks

Grundregel für jede Code-Änderung (entspricht `.github/workflows/ci.yml`):

- `pnpm lint`, `pnpm format:check`, `pnpm typecheck`
- `pnpm test` (Unit-Tests)
- `pnpm test:integration` (gegen PostgreSQL/PostGIS; CI läuft mit und ohne `REDIS_URL`)
- `pnpm openapi:check` (OpenAPI-Drift)
- `pnpm build`

Keine Tests gegen produktive Systeme oder Daten, wenn das nicht ausdrücklich Teil des Auftrags ist. Strengere Regeln eines einzelnen Auftrags haben Vorrang.

## 8. Dokumentations-Matrix

| Quelle                                            | Verbindlich für                                                                   |
| ------------------------------------------------- | --------------------------------------------------------------------------------- |
| Code + Tests                                      | tatsächliches Runtime-Verhalten                                                   |
| [`openapi/openapi.json`](../openapi/openapi.json) | öffentlicher API-Vertrag                                                          |
| [`docs/adr/*`](./adr/)                            | konkrete Architekturentscheidungen und ihre Begründung                            |
| [`docs/ARCHITECTURE.md`](./ARCHITECTURE.md)       | aktuelle technische Architektur und Modulgrenzen                                  |
| [`docs/DEPLOYMENT.md`](./DEPLOYMENT.md)           | Selbstbetrieb, Importe, Wartungs-CLIs                                             |
| [`ROADMAP.md`](../ROADMAP.md)                     | aktueller, offener und geplanter Scope                                            |
| `docs/PROJECT_GUIDE.md` (diese Datei)             | dauerhafte Projektregeln und Repository-Kontext                                   |
| [`OPEN_DATA_SOURCES.md`](./OPEN_DATA_SOURCES.md)  | Bestandsaufnahme möglicher weiterer Datenquellen; Kontext, nicht aktuelle Vorgabe |

Bei Widersprüchen gilt die Reihenfolge der Tabelle von oben nach unten: Code und Tests vor OpenAPI, OpenAPI vor ADRs, ADRs vor ARCHITECTURE. Historische Aussagen werden nicht übernommen, nur weil sie irgendwo stehen; einen Widerspruch benennen, statt ihn stillschweigend aufzulösen.

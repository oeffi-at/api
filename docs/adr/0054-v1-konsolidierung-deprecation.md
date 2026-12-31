# ADR-0054: /v1 konsolidieren, Pfade umbenennen mit Deprecation-Frist

- Status: Accepted
- Datum: 2026-12-05

## Kontext

Die API ist über zwei Jahre gewachsen. Seit 2026-12-03 wird `/v1` schrittweise bereinigt, statt eine `/v2` zu bauen: neue Dinge kommen additiv dazu, alte werden als veraltet markiert und erst in einem Major-Release entfernt. Einzige Nutzer sind `wien.öffi.at` und die eigenen Einbett-Anzeigen.

Offene Stellen (Plan Phase 4, S1–S10):

- Haltestellen und Linienverläufe liegen unter `/v1/monitor/…`, obwohl sie längst nicht mehr nur dem Abfahrtsmonitor dienen.
- `operationId` und Tags im OpenAPI-Dokument sind uneinheitlich (teils automatisch, teils fehlend).
- `GET /v1/disruptions` kennt `category_id`, aber nicht die Filter, die die Statistik schon hat (`station_id`, `type`).
- Wiederkehrende Query-Bausteine (Linien-IDs, Datumsangaben, Lifecycle, Typ) sind je Route einzeln definiert.
- `kind_meta` war in ARCHITECTURE als „nicht kanonisch“ beschrieben, wird aber vom Frontend für Aufzüge gebraucht (2026-12-03: offizieller Vertragsbestandteil).

## Entscheidung

**Neue Pfade, alte bleiben als Alias**

| Alt (deprecated)                            | Neu                                 |
| ------------------------------------------- | ----------------------------------- |
| `GET /v1/monitor/stations`                  | `GET /v1/stations`                  |
| `GET /v1/monitor/stations/directory`        | `GET /v1/stations/directory`        |
| `GET /v1/monitor/stations/{id}`             | `GET /v1/stations/{id}`             |
| `GET /v1/monitor/stations/{id}/departures`  | `GET /v1/stations/{id}/departures`  |
| `GET /v1/monitor/stations/{id}/disruptions` | `GET /v1/stations/{id}/disruptions` |
| `GET /v1/monitor/lines/{line}/route`        | `GET /v1/lines/{line}/route`        |

Ein Alias leitet die Anfrage intern an den neuen Pfad weiter (`registerDeprecatedAlias`, `src/api/v1/shared/deprecation.ts`). Antwort, Caching, ETag/304 und Rate-Limits sind dadurch identisch. Zusätzlich setzt er drei Header:

- `Deprecation: @1796428800` (RFC 9745, seit 2026-12-05),
- `Sunset: Wed, 31 Mar 2027 00:00:00 GMT` (RFC 8594),
- `Link: <neuer Pfad>; rel="successor-version"`.

Im OpenAPI-Dokument stehen die Aliasse mit `deprecated: true` und eigener `operationId` (Endung `Legacy`).

**Veraltete Parameter**

- `category_id` auf `GET /v1/disruptions` ist deprecated; Ersatz ist `type` (fachlicher Meldungstyp wie in der Statistik). Kategorie-IDs sind ein Detail der Wiener-Linien-Quelle.

**Neue Filter auf `GET /v1/disruptions`**

- `station_id`: Meldungen einer Haltestelle, gleiche Zuordnung wie `GET /v1/stations/{id}/disruptions` (ADR-0023/0027). Nur mit Anbieter Wiener Linien; mit anderem `provider` oder mit `line_ids` kombiniert 400, unbekannte Haltestelle 404.
- `type`: einer oder mehrere Meldungstypen (`acute`, `construction`, `elevator`, `stop_change`, `planned`), dieselbe Ableitung wie die Statistik (`notice-type-sql.ts`).

**OpenAPI**

- Jede Operation hat eine handgepflegte `operationId` und genau einen Tag (`src/api/v1/operations.ts`). Der Generator bricht ab, wenn eine Route dort fehlt; ein Test hält das fest.
- Die Versionierungsregel steht in `info.description`.

**Vertrag `kind_meta`**

- `kind_meta` ist Teil des öffentlichen Vertrags (nur bei `kind: "elevator"` befüllt). Felder werden nur additiv ergänzt. Filtern danach bleibt nicht vorgesehen.

**Gemeinsame Query-Bausteine**

- `src/api/v1/shared/query-params.ts` hält `line_ids`, `lifecycle`, ISO-Zeitangaben und `type`.

**Entfernen**

- Aliasse und `category_id` werden frühestens nach dem Sunset-Datum und nur in einem Major-Release entfernt. Vorher stellt das Frontend auf die neuen Pfade um (S10) und die Zugriffslogs zeigen keine Aufrufe der alten Pfade mehr.

## Folgen

- Bestehende Clients laufen unverändert weiter; Antworten der alten Pfade tragen die Deprecation-Header.
- Das OpenAPI-Dokument wird größer (Aliasse doppelt dokumentiert), bis sie entfernt sind.
- `/v2` ist damit vorerst nicht nötig.
- Code-Aufteilung ohne Vertragsänderung: Schemas und Mapper der Störungen liegen in `disruption-model.ts`, der Linienverlauf in `line-route.route.ts`.
- IDs (`id`, `…_id`, `rbl`) sind im OpenAPI-Dokument als `integer` beschrieben, die Haltestellen-ID im Pfad als Pflichtangabe. Für Clients ändert sich am JSON nichts.

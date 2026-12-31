# ARCHITECTURE.md — Architektur

Technische Architektur und Modulgrenzen von `oeffi-api`. Technische Basis, Repository-Kontext und dauerhafte Projektregeln stehen in [PROJECT_GUIDE.md](./PROJECT_GUIDE.md); dieses Dokument wiederholt sie nicht. Es entstand in der Aufbauphase aus der Bestandsaufnahme des Vorgängersystems; die Legacy-Vergleiche darin sind entsprechend historischer Kontext.

Jede Architekturentscheidung ist als eigene [ADR](./adr/) dokumentiert; dieses Dokument fasst die Ergebnisse zusammen und verweist darauf. Bei Abweichungen zwischen diesem Dokument und einer neueren ADR gilt die ADR.

## 1. Leitprinzipien

- **Kanonisches, providerunabhängiges Modell.** Provider-Adapter übersetzen externe Daten in ein internes Modell. Provider-spezifische Rohfelder erreichen weder Controller noch dominieren sie das DB-Schema, noch erreichen sie Frontend oder öffentliche API direkt.
- **Kleine Provider-Capabilities statt einer großen Schnittstelle.** Ein Provider implementiert nur, was seine Quelle tatsächlich unterstützt.
- **Ein gemeinsames Störungsmodell über alle Anbieter.** Provider/Betreiber werden über Felder und Filter unterschieden, nicht durch getrennte APIs.
- **Testbarkeit als Designziel.** Die stärkste Eigenschaft der Legacy-Codebasis sind ihre fixture-getesteten, reinen Funktionen (`DisruptionKindClassifier`, `DisruptionLocationsTest`, `GeoJsonBuilderTest` u. a.) — dieses Muster wird strukturell fortgeführt, nicht nur als Konvention.

## 2. Kanonisches Datenmodell

Das Kernmodell behandelt mindestens folgende Konzepte getrennt behandelt: Provider, Betreiber, Verkehrsmittel, Linie, Haltestelle, Störung, Auswirkung, geografische Zuordnung, Status/Zeitraum, externe Referenz, Änderungsversion, Importlauf, Quellenzustand.

### 2.1 Entitäten

| Entität                                            | Kernfelder                                                                                                                                                                                                                                                                 | Beziehungen                                                                | Herkunft                                                                                                                                                         |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Provider**                                       | `id` (Slug, z. B. `wiener-linien`, `oebb`, `geosphere`), `display_name`, `kind` (`transit_provider`\|`weather_provider`), `capabilities[]`, `active`                                                                                                                       | referenziert von Operator, Line, Stop, Disruption, ImportRun, SourceStatus | neu — Legacy hat kein explizites Provider-Konzept (WL war implizit, ÖBB als vollständig paralleles Tabellenset angeflanscht)                                     |
| **Operator** (Betreiber)                           | `id`, `slug`, `name`, `provider_id` (liefernder Provider), `active`                                                                                                                                                                                                        | `Line.operator_id`                                                         | **neu, kein Legacy-Äquivalent** — Legacy setzt WL-Alleinstellung implizit voraus                                                                                 |
| **Mode** (Verkehrsmittel)                          | `id`, `slug` (tram/bus/u_bahn/regionalbus/nightline/badner_bahn/s_bahn/oebb), `label_de`, `label_en?`                                                                                                                                                                      | `Line.mode_id`                                                             | aus `line_type` herausgelöst (siehe §2.3)                                                                                                                        |
| **Line** (Linie)                                   | `id`, externe Identität, `operator_id`, `mode_id`, `name`, `color` (nullable → Mode-Default)                                                                                                                                                                               | gehört zu Operator + Mode; Ziel von DisruptionImpact                       | `line` + `line_type` + `line_color`, aufgeteilt                                                                                                                  |
| **Stop** (Haltestelle)                             | `id`, `name`, `municipality_id`, `geom` (PostGIS Point), `coordinate_precision_m`                                                                                                                                                                                          | Ziel von DisruptionImpact; besitzt ExternalReference je Provider           | `station` + `wl_station` + `station_id`, vereinheitlicht                                                                                                         |
| **Disruption** (Störung)                           | `id` (interner PK), `public_id`, `provider_id`, `operator_id`, `category_id`, `kind` (gespeichert, siehe §2.4), `is_news`, `status`, `title`, `description`, `description_html`, `start_time`, `end_time`, `resume_time`, `first_seen_at`, `last_changed_at`, `deleted_at` | hat viele DisruptionImpact, DisruptionVersion, ExternalReference           | `traffic_info` + `traffic_info_group` zusammengeführt                                                                                                            |
| **DisruptionImpact** (Auswirkung + geo. Zuordnung) | `id`, `disruption_id`, `line_id?`, `stop_id?`, `precision`, `geom?`, `order`, `kind_meta?` (JSONB, s. u.)                                                                                                                                                                  | Kind von Disruption                                                        | `traffic_info_line` + `traffic_info_platform` + `traffic_info_elevator`-Ortsfelder, generalisiert                                                                |
| **DisruptionVersion** (Änderungsversion)           | `id`, `disruption_id`, `version_no`, `content_hash`, `valid_from`, `valid_to?` (null = aktuell), Snapshot von Titel/Beschreibung/Status/Zeiten, `import_run_id`                                                                                                            | Verlauf von Disruption                                                     | `traffic_info_update` + `traffic_info.last_description`-Mechanismus, formalisiert                                                                                |
| **ExternalReference** (externe Referenz)           | `id`, `entity_type`, `entity_id`, `provider_id`, `external_id`, `first_seen_at`, `last_seen_at`                                                                                                                                                                            | hängt an jeder Entität mit Provider-Identität                              | `traffic_info.wl_id`, `oebb_disruption.oebb_id`; ersetzt das flache `ids[]`-Array (wird zu einer abgeleiteten Query)                                             |
| **DisruptionMemberState** (Mitgliedszustand)       | `external_reference_id` (PK/FK, `ON DELETE CASCADE`), `start_time`, `end_time`, `resume_time` (unaggregiert je Feed-Eintrag), `is_present`, `missing_since_at`, `last_seen_import_run_id`                                                                                  | 1:1 zu ExternalReference einer Störung                                     | — (neu, [ADR-0035](./adr/0035-disruption-lifecycle-member-state.md): Lifecycle je Gruppenmitglied; Gruppenzeiten der Disruption sind nur Anzeige-/Aggregatdaten) |
| **ImportRun** (Importlauf)                         | `id`, `provider_id`, `source`, `started_at`, `finished_at`, `status`, `records_read/created/changed/unchanged/skipped`, `validation_errors`, `technical_errors`, `triggered_by`                                                                                            | referenziert von DisruptionVersion                                         | `import_metrics`, **mit von Anfang an funktionierendem, getestetem Bereinigungspfad** (siehe §7)                                                                 |
| **SourceStatus** (Quellenzustand)                  | `source` (PK), `status`, `last_success_at`, `last_attempt_at`, `message`, `updated_at`, `provider_id`                                                                                                                                                                      | konsumiert von `/v1/context`                                               | nahezu 1:1-Portierung von `source_status` (Migration 007)                                                                                                        |
| **Category**                                       | `id`, `group_id`, `name`, `title`, `short_name`, `is_news` (explizites Boolean)                                                                                                                                                                                            | referenziert von Disruption                                                | `traffic_info_category` + `traffic_info_category_group`, `is_news` ersetzt die Magic Number `13296`                                                              |

### 2.2 Legacy → kanonisch: Mapping-Übersicht

| Legacy                                                             | Kanonisch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `traffic_info` + `traffic_info_group`                              | **Disruption**; Gruppenmitglieder werden zu **ExternalReference**-Zeilen statt eines gespeicherten `ids[]`-Arrays                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `traffic_info.category` (roher Int)                                | **Category** (via ExternalReference) + abgeleitetes **kind**/**is_news**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `traffic_info_line` + `traffic_info_platform`                      | **DisruptionImpact**-Zeilen (linien-/haltestellenbezogen)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `traffic_info_elevator` (`reason,location,station,status,towards`) | fällt in Disruption mit `kind=elevator`; die schmalen Aufzugs-spezifischen Felder (`reason`,`towards`) rechtfertigen **keine** eigenen Top-Level-Spalten auf der gemeinsamen Tabelle — sie landen in `DisruptionImpact.kind_meta` (JSONB). Seit [ADR-0054](./adr/0054-v1-konsolidierung-deprecation.md) ist `kind_meta` Teil des öffentlichen Vertrags (nur additiv erweiterbar), aber kein Filterkriterium. Das setzt die Vorgabe „providerspezifische Rohfelder dürfen das Datenbankschema nicht dominieren" konsequent auch für kind-spezifische Felder um. |
| `line` + `line_type` + `line_color`                                | aufgeteilt in **Line** + **Mode** — `line_type` vermischt heute drei unabhängige Dinge: Verkehrsmittel-Klassifikation, WL-spezifische Anzeige-Metadaten (`color`,`pos`) und eine WL-spezifische Auto-Klassifikations-Regex (`name_pattern`,`wl_name`). Da das kanonische Modell Verkehrsmittel und Betreiber als getrennte Konzepte führt, kann diese Vermischung nicht unverändert übernommen werden.                                                                                                                                                         |
| `station` + `wl_station` + `station_id`                            | eine kanonische **Stop**-Entität, beseitigt die bestätigt redundanten WL-Duplikatspalten auf `station`                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `oebb_disruption` + `oebb_disruption_state`                        | dasselbe kanonische **Disruption**/**DisruptionImpact**-Modell wie Wiener Linien, mit `provider_id='oebb'`; die Bundesland-Liste (`state`) bildet sich entweder auf `area`-Präzision ab oder landet im `provider_meta`-Escape-Hatch (siehe [ADR-0005](./adr/0005-unified-disruptions-endpoint.md)) — keine eigene Tabelle/eigenes Modell                                                                                                                                                                                                                       |
| `import_metrics`/`api_metrics`                                     | `import_metrics` → **ImportRun** (nur Import-Seite). `api_metrics`' Request-Timing ist ein generisches Observability-Anliegen für `platform/logging`, **kein** Domänenmodell-Konzept                                                                                                                                                                                                                                                                                                                                                                           |
| `source_status`                                                    | **SourceStatus**, nahezu 1:1                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

### 2.3 Warum Mode von Line getrennt wird

Siehe Mapping-Tabelle oben — Details zur Begründung in [ADR-0002](./adr/0002-module-boundaries.md) (Modulgrenzen) analog: die Trennung von Konzepten, die heute in einer Tabelle/Klasse vermischt sind, ist ein wiederkehrendes Muster in dieser Architektur (Mode/Operator/Line ebenso wie die Modul-Anpassungen in §3).

### 2.4 `kind` — gespeichert statt pro Anfrage berechnet

**Entscheidung** ([ADR-0003](./adr/0003-disruption-kind-as-stored-field.md)): `kind` wird einmalig bei der Import-Normalisierung durch eine TypeScript-Portierung der `DisruptionKindClassifier`-Regeln berechnet und zusammen mit einer `classifier_version`-Spalte gespeichert.

Begründung:

1. macht `kind` ohne Neuberechnung pro Anfrage filterbar/abfragbar in der öffentlichen API;
2. hält die Klassifikation deterministisch an einer einzigen Stelle (dem Normalisierungsschritt) statt sie in mehreren Controllern potenziell abweichend neu abzuleiten;
3. `classifier_version` erlaubt es, eine künftige Regeländerung zu erkennen und gezielt per CLI-Job zurückzudatieren, statt alte Daten stillschweigend neu zu interpretieren — eine explizite Wartbarkeitsverbesserung gegenüber Legacy, wo die Regel zwar an einer Stelle lebt, aber bei jedem Lesevorgang neu ausgewertet wird.

### 2.5 Standort-Präzision — Vereinheitlichung

**Entscheidung** ([ADR-0004](./adr/0004-location-precision-enum.md)): kanonisches Enum `stop | line | coordinates | area | unknown` (Umbenennung von Legacys `station`→`stop` und `none`→`unknown`, zur Konsistenz mit der Frontend-Benennung).

Es wird explizit dokumentiert, dass heute nur `stop`, `line` und `unknown` von irgendeinem Provider tatsächlich produzierbar sind; `coordinates` und `area` sind für künftige Provider reserviert, die rohe Geometrie oder gebietsbezogene Auswirkungen liefern (z. B. eine ÖBB-Bundesland-Ebene, oder ein künftiger Provider mit direkten Lat/Lon-Angaben ohne auflösbare Haltestelle). Die „nie Koordinaten erfinden"-Garantie aus `DisruptionLocationsTest` wird als verbindliche Invariante und Pflichttest für Phase 2 übernommen.

## 3. Modulgrenzen

Grundstruktur; die Anpassungen gegenüber der ursprünglich vorgeschlagenen Struktur sind in [ADR-0002](./adr/0002-module-boundaries.md) festgehalten:

```text
src/
  app/
  modules/
    shared/            # NEU — modulübergreifende Ports/DTOs
    disruptions/
      domain/          # NEU — reine Fachlogik: Kind-Klassifikator, Dedup/Gruppierung, Standort-Ableitung
    operators/
    lines/
    stops/
    map/
    weather/
    source-health/
  providers/
    wiener-linien/
    oebb/
    geosphere/
  platform/
    database/
    http/
    logging/
    security/
    errors/           # NEU (Phase 1) — AppError + einheitliche Fehler-Envelope, siehe ADR-0002 Punkt 6
  jobs/
  api/
```

Seither hinzugekommen (Details in den jeweiligen ADRs): `modules/monitor` (Abfahrtsmonitor, ADR-0013/0023/0025/0033), `modules/editorial-notices`, `modules/migration-compare` (Legacy-Vergleich), `modules/timetable` mit `providers/gtfs` (Soll-Fahrplan, ADR-0055) sowie `platform/cache` (ADR-0021), `platform/notifications` (ADR-0022), `platform/media` (ADR-0018), `platform/config` und `platform/openapi`.

1. **`modules/shared/`** — `StaticTransitDataProvider` wird von `modules/lines`, `modules/stops` und indirekt `modules/map` konsumiert; ohne gemeinsames Zuhause würde entweder ein Modul den Port künstlich „besitzen" oder er würde dupliziert. Beherbergt modulübergreifende Ports/DTOs (Provider-/Operator-Referenztypen, `StaticTransitDataProvider`).
2. **Provider-Capability-Interfaces gehören dem konsumierenden Modul, nicht `providers/*`.** `modules/disruptions` definiert `DisruptionProvider`; `providers/wiener-linien` und `providers/oebb` implementieren es. Dependency-Inversion: `modules/*` bleibt der stabile Kern, `providers/*` bleibt austauschbar/pluggable — passend zum Ziel, weitere Verkehrsunternehmen ohne Änderung am Kernmodell zu ermöglichen.
3. **Reine Fachregeln bekommen einen eigenen Unterordner** `modules/disruptions/domain/` — Kind-Klassifikator, Dedup/Gruppierungs-Hash+Zeitfenster-Algorithmus, Standort-Präzisions-Ableitung, getrennt von Repository-/Controller-Code. Bildet direkt die stärkste Eigenschaft der Legacy-Codebasis nach (fixture-getestete reine Funktionen) und erfüllt die Vorgabe „Unit-Tests für fachliche Normalisierung" strukturell statt nur konventionell.
4. **`jobs/` bleibt reine Orchestrierung.** Fachlogik (Validierung, Dedup, Persistenz) lebt in den Modulen; `jobs/` löst nur einen Provider-Client auf, ruft Modul-Funktionen in Sequenz auf und behandelt CLI-Argumente/Exit-Codes. Lauf-Buchführung (`ImportRun`, `SourceStatus`) wird zentral in `modules/source-health/` gebündelt, von jedem Job aufgerufen — nicht pro Provider dupliziert. Das vermeidet direkt den Legacy-Fehler „`import_metrics`-Bereinigung existiert, wird aber nie aufgerufen", indem Lauf-Buchführung ein einziger, gemeinsamer, testbarer Code-Pfad ist statt verstreuter Pro-Importer-Logik.
5. **`api/` behält eine eigene Public-Response-DTO-Zuordnung, getrennt von modul-internen DTOs.** Zweistufige Übersetzung: Provider-roh → kanonisches internes Modell (in `modules/*`) → öffentliche API-Vertragsform (in `api/`). Das verallgemeinert die Vorgabe „Provider-Felder dürfen das Frontend nicht erreichen" um eine Stufe: auch interne Modul-DTOs dürfen nicht direkt als öffentliche API-Form durchsickern, da beide unterschiedliche Stabilitäts-/Versionierungsbedürfnisse haben (internes Modell darf sich frei weiterentwickeln, öffentliche Form ist OpenAPI-fixiert).

`DeletionGuard` (das generische 50%/≤5-Zeilen-Schwellenwert-Muster aus Legacy) startet in `modules/disruptions/domain/` (heute einziger Konsument); eine Beförderung nach `platform/` erfolgt erst, wenn ein zweites Modul dieselbe generische Policy benötigt — explizit als Vermeidung verfrühter Abstraktion dokumentiert, nicht als dauerhafte Einschränkung.

`platform/security` (HTML-Sanitizer) und `platform/http` (SSRF-sicherer Client) wie vorgeschlagen bestätigt: beide sind echte modulübergreifende Infrastruktur, mehrfach von Providern/Modulen genutzt — passend dazu, dass `HtmlSanitizer`/`SafeHttpClient` in Legacy bereits eigenständige, nicht-domänenspezifische Klassen sind.

6. **`platform/errors/`** (während Phase 1 ergänzt, siehe [ADR-0002](./adr/0002-module-boundaries.md) Punkt 6) — `AppError` und die einheitliche `{error:{code,message,details?}}`-Envelope (ADR-0006), vom Hono-`onError`-Hook in `app/` genutzt und ab Phase 2 von jeder `modules/*`/`api/*`-Schicht wiederverwendbar.

Maschinelle Übersetzung ([ADR-0034](./adr/0034-machine-translation-enrichment.md)) ist reines Enrichment:

- `modules/translations/` ist generisch: `TranslationProvider`-Port, Source Hash, HTML-Schutz, Budget-Planer, globaler `translation_cache`.
- `modules/disruptions/translation/` ist störungsspezifisch: Eligibility („nur neue Daten“), Übersetzungslauf, Anreicherung beim Lesen.
- `providers/azure-translator/` ist die Azure-Implementierung.
- Der Job läuft nachgelagert (`jobs/translate-disruptions.ts`), nie im Import oder Request-Pfad. Das deutsche Original bleibt kanonisch.

## 4. Provider-Capabilities

Vier kleine Fähigkeiten statt einer großen Schnittstelle: `DisruptionProvider`, `StaticTransitDataProvider`, `DepartureProvider`, `JourneyPlannerProvider`.

| Provider      | Implementierte Capability(s)                         | Begründung                                                                            |
| ------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Wiener Linien | `DisruptionProvider` + `StaticTransitDataProvider`   | liefert sowohl Echtzeit-Störungen als auch statische Linien-/Haltestellendaten        |
| ÖBB           | `DisruptionProvider`                                 | nur Störungsmeldungen, keine statischen Linien-/Haltestellendaten über diesen Adapter |
| GeoSphere     | keine der vier — eigene `WeatherProvider`-Capability | GeoSphere ist ein Weather-Provider, kein Transit-Provider                             |

Azure AI Translator implementiert ausschließlich `TranslationProvider` (`modules/translations/provider.ts`, ADR-0034). Das ist eine Enrichment-Capability, keine Transit-Capability.

## 5. Querschnittsthemen

- **HTML-Sanitizing** → `platform/security`, Verhaltensvorgabe: `libs/Security/HtmlSanitizer.php` (Tag-Allowlist, URL-Schema-Ablehnung, Link-`rel`-Erzwingung).
- **SSRF-sicherer HTTP-Client** → `platform/http`, Verhaltensvorgabe: `libs/Http/SafeHttpClient.php` (Redirect-Hop-Re-Validierung, Byte-Cap, Fail-safe-Rückgabe).
- **Logging** → `platform/logging`, strukturierte Logs ohne Secrets/unnötige PII (dauerhafte Sicherheitsvorgabe, siehe PROJECT_GUIDE.md §4).
- **Fehlerbehandlung** → `platform/errors` (seit Phase 1), `AppError` + einheitliche Fehler-Envelope, genutzt vom `onError`-Hook in `app/`.

## 6. Importlauf- und Quellenzustand-Modell

`jobs/` ruft für jeden Lauf `modules/source-health/` auf, um eine `ImportRun`-Zeile zu erzeugen (Start/Ende, Status, gelesene/erzeugte/geänderte/unveränderte/übersprungene Datensätze, Validierungs-/technische Fehler) und `SourceStatus` zu aktualisieren. Diese Zentralisierung ist der direkte Gegenentwurf zum Legacy-Fund, dass `MetricsRepository::purgeOlderThan()` existiert, aber nie aufgerufen wird: die Bereinigung von `ImportRun`-Historie muss von Anfang an Teil desselben getesteten Code-Pfads sein, nicht ein separates, potenziell vergessenes Feature.

## 7. Datenbankzugriff

Siehe [ADR-0001](./adr/0001-database-access-library.md) für die vollständige Begründung. Kurzfassung: **Kysely**, aufgrund der SQL-Transparenz (ausdrückliche Anforderung der ursprünglichen Projektvorgabe) und der besseren PostGIS-Anbindung über die `sql`-Escape-Hatch. Migrationen werden unabhängig von der Bibliothekswahl handgeschrieben und reviewt (kein Diff-basiertes Auto-Migrationswerkzeug als Quelle der Wahrheit).

## 8. API-Grundsätze

Dauerhafte Grundsätze für `/v1`; der konkrete Vertrag steht ausschließlich in `openapi/openapi.json`.

- Zeitangaben einheitlich als ISO 8601 mit Zeitzone.
- Stabile öffentliche Identitäten (Slugs mit Redirect für Legacy-IDs), keine internen Datenbank-IDs als einzige langfristige Identität ([ADR-0007](./adr/0007-public-disruption-identity.md)).
- Einheitliches Response- und Fehler-Envelope, begrenzte Pagination ([ADR-0006](./adr/0006-api-envelope-and-pagination.md)).
- Strikt validierte Query-Parameter ([ADR-0020](./adr/0020-strict-query-parameter-validation.md)).
- ETag bzw. Revisionskennung und sinnvolle `Cache-Control`-Header für große oder selten ändernde Antworten ([ADR-0011](./adr/0011-static-data-scope-and-map-endpoint.md)).
- Klar definierte `null`-Semantik; HTML nur klar gekennzeichnet und sanitisiert.
- Ein gemeinsames Modell für alle Anbieter; Provider-Rohdaten (`provider_meta`) sind kein Vertragsbestandteil ([ADR-0005](./adr/0005-unified-disruptions-endpoint.md)).

## 9. Offene Architekturfragen

Siehe [ROADMAP.md](../ROADMAP.md) (Abschnitt „Planned“) und die ADRs mit Status „Proposed“.

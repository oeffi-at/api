# Architecture Decision Records

Jede ADR in diesem Verzeichnis folgt demselben Template und ist einzeln überprüfbar, damit eine spätere Session eine einzelne Entscheidung akzeptieren oder ersetzen kann, ohne das gesamte [ARCHITECTURE.md](../ARCHITECTURE.md) neu lesen zu müssen.

## Template

```markdown
# ADR-NNNN: <Titel>

- **Status**: Proposed | Accepted | Superseded
- **Datum**: YYYY-MM-DD

## Kontext

<Warum steht diese Entscheidung an?>

## Entscheidung

<Was wird entschieden?>

## Konsequenzen

<Was folgt daraus, positiv wie negativ?>

## Alternativen

<Welche anderen Optionen wurden erwogen und warum verworfen?>
```

Ältere ADRs verweisen auf den „Rebuild-Plan“ und dessen Phasen. Gemeint ist die ursprüngliche Projektvorgabe aus der Aufbauphase; sie ist nicht mehr Teil des Repositorys. Maßgeblich für dauerhafte Projektregeln ist heute [PROJECT_GUIDE.md](../PROJECT_GUIDE.md); die Entscheidungen der ADRs selbst gelten unverändert.

Die meisten in Phase 0 erstellten ADRs (0002–0006) sind inzwischen **Accepted (bestätigt durch Phase-2-Umsetzung)** — ADR-0001 und ADR-0007 wurden bereits davor geprüft und direkt als **Accepted** markiert. Aktuell offen (Entscheidung ausstehend): ADR-0008 (bestätigungsabhängig), ADR-0030 sowie der Options-B-Teil von ADR-0031.

Die Nummer 0053 ist nicht vergeben.

## Index

| ADR                                                         | Titel                                                                                                   | Status                                       |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| [0001](./0001-database-access-library.md)                   | Datenbankzugriffsbibliothek — Kysely statt Drizzle                                                      | Accepted                                     |
| [0002](./0002-module-boundaries.md)                         | Modulgrenzen — Anpassungen der vorgeschlagenen `src/`-Struktur                                          | Accepted (bestätigt durch Phase-2-Umsetzung) |
| [0003](./0003-disruption-kind-as-stored-field.md)           | `kind` als gespeichertes Feld statt Pro-Anfrage-Berechnung                                              | Accepted (bestätigt durch Phase-2-Umsetzung) |
| [0004](./0004-location-precision-enum.md)                   | Kanonisches Standort-Präzisions-Enum                                                                    | Accepted (bestätigt durch Phase-2-Umsetzung) |
| [0005](./0005-unified-disruptions-endpoint.md)              | Vereinheitlichter `/v1/disruptions`-Endpoint statt anbieterspezifischer Endpunkte                       | Accepted (bestätigt durch Phase-2-Umsetzung) |
| [0006](./0006-api-envelope-and-pagination.md)               | Einheitliches Response-Envelope und Pagination-Format                                                   | Accepted (bestätigt durch Phase-2-Umsetzung) |
| [0007](./0007-public-disruption-identity.md)                | Öffentliche Identität einer Störung (ID vs. Slug)                                                       | Accepted                                     |
| [0008](./0008-sse-streaming-not-carried-over.md)            | SSE/Streaming wird nicht in v1 übernommen                                                               | Proposed — abhängig von Bestätigung          |
| [0009](./0009-oebb-category-and-state-mapping.md)           | ÖBB-Adapter — Kategorie-IDs, Bundesland-Zustandsliste, Klassifikator-Wiederverwendung                   | Accepted                                     |
| [0010](./0010-weather-context-shape.md)                     | `GET /v1/context`s `weather`-Feldform                                                                   | Accepted                                     |
| [0011](./0011-static-data-scope-and-map-endpoint.md)        | Statische Netzdaten — Quellenumfang, PostGIS-Modell, `GET /v1/map`                                      | Accepted                                     |
| [0012](./0012-disruption-confirmations-policy.md)           | Störungsbestätigungen — Missbrauchsschutz, Datenschutz, Aufbewahrung, Aussagekraft                      | Accepted                                     |
| [0013](./0013-monitor-stop-identity.md)                     | Abfahrtsmonitor — eigenes Identitätsmodell, Quellenwahl, Live-Proxy ohne Cache                          | Accepted                                     |
| [0014](./0014-stop-change-classification.md)                | Klassifikation von Haltestellenverlegungen/-auflassungen (`is_stop_change`)                             | Accepted                                     |
| [0015](./0015-duplicate-consolidation.md)                   | Nachträgliche Zusammenführung duplizierter Störungen                                                    | Accepted                                     |
| [0016](./0016-planned-vs-acute.md)                          | „Geplant" als abgeleiteter Anzeigezustand, nicht als gespeichertes Feld                                 | Accepted                                     |
| [0017](./0017-construction-detection-by-title.md)           | Bauarbeiten-Erkennung am Titel, nicht mehr an die Kategorie 13296 gebunden                              | Accepted                                     |
| [0018](./0018-news-media-hosting-and-origin.md)             | News-Medien — Host-Allowlist, Origin-Grenze, Aufräumen                                                  | Accepted                                     |
| [0019](./0019-bounded-http-retries.md)                      | Begrenzte Retries in `safeFetch` — Klassifikation, Scope, Live-Monitor-Ausnahme                         | Accepted                                     |
| [0020](./0020-strict-query-parameter-validation.md)         | Strikte Query-Parameter-Validierung und einheitliches Fehler-Envelope                                   | Accepted                                     |
| [0021](./0021-optionaler-redis-cache.md)                    | Optionaler Redis-Cache — Opt-in, Namensraum-Versionierung, geteilte Instanz                             | Accepted                                     |
| [0022](./0022-betriebs-benachrichtigungen.md)               | Betriebs-Benachrichtigungen per E-Mail — Auslöser, Wiederholungsregel, Datenschutz                      | Accepted                                     |
| [0023](./0023-monitor-station-disruption-correlation.md)    | Abfahrtsmonitor — Störungsmeldungen nach Haltestelle statt nur nach Linie (RBL-Korrelation)             | Accepted                                     |
| [0024](./0024-external-id-reuse-and-disruption-identity.md) | Wiederverwendete externe IDs lassen eine Störung mehrere unzusammenhängende Ereignisse repräsentieren   | Accepted                                     |
| [0025](./0025-monitor-line-route.md)                        | Abfahrtsmonitor — schematischer Linienverlauf                                                           | Accepted                                     |
| [0026](./0026-oebb-kill-switch-completeness.md)             | `OEBB_ENABLED` als Kill-Switch für die ÖBB-Quelle                                                       | Accepted                                     |
| [0027](./0027-public-disruption-location-scope.md)          | Normalisierte Stationsbetroffenheit im öffentlichen `Disruption`-Modell                                 | Accepted                                     |
| [0028](./0028-group-split.md)                               | Kill-Group — bereits gruppierte Störungen wieder trennen, wenn ihre Mitglieder auseinanderdriften       | Accepted                                     |
| [0029](./0029-diverged-group-backfill.md)                   | Einmaliges Backfill-CLI für bereits diverged Störungsgruppen, plus Fix des "last writer wins"-Fallbacks | Accepted                                     |
| [0030](./0030-stop-removal-lifecycle.md)                    | Umgang mit dauerhaft aus der Quelle entfernten Haltestellen (Audit-Trail, Aufbewahrung, Korrelation)    | Proposed                                     |
| [0031](./0031-terse-short-disruption-enrichment.md)         | Knappe Kurz-Störungstexte und fehlende Linienzuordnung (category_id 3)                                  | Accepted (Option A) / Proposed (Option B)    |
| [0032](./0032-description-changed-at.md)                    | `description_changed_at` — Textänderung getrennt von Datenänderung                                      | Accepted                                     |
| [0033](./0033-wl-ogd-source-migration.md)                   | Abfahrtsmonitor-Quellenwechsel auf die aktuell gepflegte WL-OGD-Quelle                                  | Accepted                                     |
| [0034](./0034-machine-translation-enrichment.md)            | Maschinelle Übersetzung DE → EN als Enrichment — nur neue Daten, Provenienz, Review/Quality             | Accepted                                     |
| [0035](./0035-disruption-lifecycle-member-state.md)         | Störungs-Lifecycle — Member-State, effektives Ende, Freshness                                           | Accepted                                     |
| [0036](./0036-disruption-feeds.md)                          | Öffentliche Störungs-Feeds (RSS 2.0 und Atom) — nur jetzt laufende Störungen                            | Accepted                                     |
| [0037](./0037-slot-ids-event-identity.md)                   | Slot-IDs, Ereignisidentität über Ursachen, Grouping-Key v2, Reparatur vermischter Historien             | Accepted                                     |
| [0038](./0038-line-route-variants.md)                       | Linienverlauf — Duplikate, Primary-Variante, Relation, richtungslose Patterns                           | Accepted                                     |
| [0039](./0039-curated-english-category-titles.md)           | Kuratierte englische Kategorietitel (`category.title_en`)                                               | Accepted                                     |
| [0040](./0040-related-disruptions.md)                       | Verwandte Störungen — Verknüpfung statt Zusammenführung                                                 | Accepted                                     |
| [0041](./0041-slug-v2.md)                                   | Slug-Schema v2 — Linienpräfix, Datum, Füllwörter, Tagesdatum                                            | Accepted, für neue Meldungen abgelöst (0051) |
| [0042](./0042-oebb-feed-default-on.md)                      | ÖBB-Feed standardmäßig aktiv — Quellenvermerk, Originallink, keine Übersetzung                          | Accepted                                     |
| [0043](./0043-disruption-statistics.md)                     | Störungsstatistik — `GET /v1/disruptions/stats` mit Linien-, Haltestellen- und Typfilter                | Accepted                                     |
| [0044](./0044-stop-notice-events.md)                        | Haltestellenhinweise — Zuordnung zur Meldung und im Text genannte Linien (`stop_notice`)                | Accepted (Regel 2026-11-16 ersetzt)          |
| [0045](./0045-june-2024-feed-incident.md)                   | Datenvorfall Juni 2024 — kurzlebige Fahrt-Meldungen im Feed, Bereinigung und Zählweise                  | Accepted                                     |
| [0046](./0046-elevator-maintenance-vs-outage.md)            | Aufzugswartung und Aufzugsstörung unterscheiden (`elevator_notice`)                                     | Accepted                                     |
| [0047](./0047-incidents.md)                                 | Vorfälle: mehrere Meldungen eines Ereignisses auf einer Seite (`incident`)                              | Accepted                                     |
| [0048](./0048-badner-bahn-line-name.md)                     | Badner Bahn: ein Linienname `WLB` für alle WL-Feeds, Abfahrten über die WL-Linien-ID                    | Accepted                                     |
| [0049](./0049-tolerant-station-search.md)                   | Tolerante Haltestellensuche: Gemeinde, Umlaute, mehrere Wörter                                          | Accepted                                     |
| [0050](./0050-campaign-texts.md)                            | Aktionstexte von Hand kennzeichnen                                                                      | Accepted                                     |
| [0051](./0051-startseite-overview-slug-v3.md)               | Startseite serverseitig rendern, `GET /v1/overview`, Slug v3                                            | Accepted                                     |
| [0052](./0052-raw-feed-per-version.md)                      | Rohe Feed-Meldung je Version speichern, 365 Tage                                                        | Proposed                                     |
| [0054](./0054-v1-konsolidierung-deprecation.md)             | /v1 konsolidieren: neue Pfade, Deprecation-Header, Filter `station_id`/`type`                           | Accepted                                     |
| [0055](./0055-soll-fahrplan-gtfs.md)                        | Soll-Fahrplan aus GTFS (Wiener Linien, ÖBB), `GET /v1/stations/{id}/timetable`                          | Accepted                                     |
| [0056](./0056-routenplanung-wl-routing.md)                  | Routenplanung über das Open-Data-Routing der Wiener Linien                                              | Proposed                                     |
| [0057](./0057-mvo-daten-oesterreich.md)                     | Daten der Mobilitätsverbünde Österreich für ganz Österreich                                             | Proposed                                     |

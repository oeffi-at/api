# Roadmap

Aktueller, offener und geplanter Scope von `oeffi-api`. Einträge unter „Planned“ und „Later / Ideas“ sind keine Zusagen und keine Priorisierung; umgesetzt wird nur, was ausdrücklich beauftragt ist (siehe [docs/PROJECT_GUIDE.md](./docs/PROJECT_GUIDE.md)). Abgeschlossene Arbeit ist in den [ADRs](./docs/adr/) und der Git-Historie dokumentiert.

## Current / In progress

- **Verbindungssuche**, [ADR-0056](./docs/adr/0056-routenplanung-wl-routing.md): `GET /v1/journeys` (Haltestelle, Adresse oder Standort, Störungen je Fahrt) und `GET /v1/places` über das Open-Data-Routing der Wiener Linien, hinter dem Schalter `ROUTING_ENABLED`.
  - Das Frontend (`oeffi-at/web`) ist auf `main` umgesetzt. ÖBB-Regional- und Fernzüge fehlen in der Quelle.

- **Soll-Fahrplan aus GTFS (Wiener Linien und ÖBB)**, [ADR-0055](./docs/adr/0055-soll-fahrplan-gtfs.md): täglicher Import, `GET /v1/stations/{id}/timetable` mit Zugnummer, Gleis und „über“-Halten für ÖBB-Züge.
  - Offen: Frontend (Ersatz bei fehlender Echtzeit, Block „Züge“), Fahrplan 2027 sobald veröffentlicht, Hauptvariante je Linie aus dem Fahrplan statt aus den OGD-Haltepunkten.

- **/v1 konsolidieren**, [ADR-0054](./docs/adr/0054-v1-konsolidierung-deprecation.md): Haltestellen unter `/v1/stations`, Linienverlauf unter `/v1/lines/{line}/route`; die alten `/v1/monitor/…`-Pfade bleiben bis 2027-03-31 als Alias mit `Deprecation`/`Sunset`-Header. `GET /v1/disruptions` kennt `station_id` und `type`, `category_id` ist deprecated.
  - Offen: Entfernen der Aliasse in einem Major-Release nach dem Sunset-Datum. Vorher muss der Archiv-Filter im Frontend (`oeffi-at/web`) von `category_id` wegkommen.

- **Schnelle Startseite und Slug v3**, [ADR-0051](./docs/adr/0051-startseite-overview-slug-v3.md).
  - `GET /v1/overview`, ETag/304 und Slug v3 für neue Meldungen sind ausgerollt (v2.9.0); das Frontend rendert die Startseite serverseitig (auf `main`, Release v2.6.0 steht aus).

- **Rohe Feed-Meldung je Version**, [ADR-0052](./docs/adr/0052-raw-feed-per-version.md): Speichern ist umgesetzt, die ADR steht noch auf „Proposed“, weil die Aufbewahrungsfrist (365 Tage, `prune-raw-versions`) nicht freigegeben ist.

- **Aufzugswartung und Aufzugsstörung unterscheiden**, [ADR-0046](./docs/adr/0046-elevator-maintenance-vs-outage.md): ausgerollt, das Frontend zeigt „Wartung“/„Außer Betrieb“.
  - Offen: Zuordnung gegen eine Live-Stichprobe prüfen.

## Planned

Offene Entscheidungen und bekannte Folgearbeiten, die jeweils eine Entscheidung oder einen eigenen Auftrag brauchen:

- **[ADR-0008](./docs/adr/0008-sse-streaming-not-carried-over.md)**: SSE/Streaming wird nicht übernommen. Status „Proposed“, die Bestätigung steht aus.
- **[ADR-0030](./docs/adr/0030-stop-removal-lifecycle.md)**: dauerhaft aus der Quelle entfernte Haltestellen (Audit-Trail, Aufbewahrung/Purge soft-gelöschter Zeilen). Status „Proposed“.
- **[ADR-0033](./docs/adr/0033-wl-ogd-source-migration.md), Folgefrage**: prüfen, ob die WFS-Kartenquelle (`OEFFLINIENOGD`/`OEFFHALTESTOGD`, [ADR-0011](./docs/adr/0011-static-data-scope-and-map-endpoint.md)) ebenfalls veraltet ist.
- **Abhängigkeiten**: Das Major-Upgrade `typescript` 7 ist zurückgestellt und braucht einen eigenen Migrationsschritt. Ungeklärt ist außerdem die Version von `@types/node` (`^26` bei Node-24-Runtime).

## Later / Ideas

Nicht verbindlich eingeplant:

- **Weitere Verkehrsunternehmen.** Für VOR wurde keine eigene Störungsquelle gefunden. Für Graz ist TRIAS (Steirischer Verkehrsverbund) die einzige bekannte Schnittstelle; sie liefert keine Störungsmeldungen. Die Umsetzung ist vertagt.
- **Offene Daten von ÖBB und Mobilitätsverbünden Österreich.** Bestandsaufnahme mit Lizenzen, Lücken und möglichen Folgeaufträgen (österreichweite Haltestellen, ÖBB-Stationsausstattung, Soll-Fahrpläne) in [OPEN_DATA_SOURCES.md](./docs/OPEN_DATA_SOURCES.md). Keine der beiden Quellen liefert Echtzeit oder Störungsmeldungen.
- **Ganz Österreich mit den Fahrplänen der Mobilitätsverbünde** ([ADR-0057](./docs/adr/0057-mvo-daten-oesterreich.md)): Haltestellen, Linien und Abfahrten laut Fahrplan für alle Bundesländer, dazu ÖBB-Störungen je Bundesland.
- **Öffentlich freigegebene API** mit API-Schlüsseln und Rate-Limits.
- **Korrelation `stops` ↔ `monitor_stations`/`monitor_platforms`.** Sie fehlt bewusst, weil keine Quelle einen stabilen Schlüssel liefert ([ADR-0013](./docs/adr/0013-monitor-stop-identity.md)).

## Bekannte Einschränkungen

Zeitangaben aus der WL-`newsList` (`ausVon`/`ausBis`) sowie aus ÖBB-Titeln und `pubDate` werden als UTC-Wanduhrzeit statt als Europe/Vienna interpretiert. Gegen reale Grenzfälle ist das nicht geprüft.

## Completed milestones

- **Fundament**: Hono-App, Kysely-Migrationen, OpenAPI-Erzeugung, CI, versionierte Releases.
- **Wiener Linien**: Störungen und News inklusive Medien-Spiegelung; idempotenter Import mit Versionierung und Deletion Guard.
- **Historienmigration**: Störungshistorie des Vorgängersystems übernommen, Legacy-IDs werden per Redirect aufgelöst ([ADR-0007](./docs/adr/0007-public-disruption-identity.md)).
- **Frontend auf `/v1`**: `oeffi-at/web` nutzt generierte OpenAPI-Typen.
- **Ergänzende Module**: ÖBB-Adapter, GeoSphere-Wetter, PostGIS-Karte (`GET /v1/map`), Störungsbestätigungen.
- **Abfahrtsmonitor und Statusseite** (Wiener Linien): Live-Abfahrten, Linienverlauf, Störungen je Haltestelle ([ADR-0023](./docs/adr/0023-monitor-station-disruption-correlation.md)), Stationsbetroffenheit im öffentlichen Störungsmodell ([ADR-0027](./docs/adr/0027-public-disruption-location-scope.md)), Wechsel auf die aktuell gepflegte WL-OGD-Quelle ([ADR-0033](./docs/adr/0033-wl-ogd-source-migration.md)), öffentliches Stationsverzeichnis.
- **Betrieb**: optionaler Redis-Cache ([ADR-0021](./docs/adr/0021-optionaler-redis-cache.md)), E-Mail-Benachrichtigungen ([ADR-0022](./docs/adr/0022-betriebs-benachrichtigungen.md)), redaktionelle Hinweise, Importe über zwei kombinierte Jobs.
- **Datenqualität**: Duplikat-Konsolidierung, Gruppen-Split, `description_changed_at` und weitere Korrekturen (ADR-0014 bis ADR-0032).
- **Störungsmodell im Frontend sichtbar** (alles in `oeffi-at/web` umgesetzt): maschinelle Übersetzung DE → EN ([ADR-0034](./docs/adr/0034-machine-translation-enrichment.md)), Lifecycle mit Member-State ([ADR-0035](./docs/adr/0035-disruption-lifecycle-member-state.md)), kuratierte englische Kategorietitel ([ADR-0039](./docs/adr/0039-curated-english-category-titles.md)), ÖBB-Feed standardmäßig aktiv mit `source_url` ([ADR-0042](./docs/adr/0042-oebb-feed-default-on.md)), Haltestellenhinweise als Ereignisse ([ADR-0044](./docs/adr/0044-stop-notice-events.md)), Vorfälle samt Vorfallseite ([ADR-0047](./docs/adr/0047-incidents.md)), Badner Bahn als `WLB` ([ADR-0048](./docs/adr/0048-badner-bahn-line-name.md)), `has_route` je Linie, `air_conditioned` je Abfahrt.
- **Störungsstatistik** ([ADR-0043](./docs/adr/0043-disruption-statistics.md)): `GET /v1/disruptions/stats` und Statistikseite; gezählt werden Vorfälle, Aktionstexte zählen nicht mit ([ADR-0050](./docs/adr/0050-campaign-texts.md)). Der Datenvorfall Juni 2024 ist bereinigt ([ADR-0045](./docs/adr/0045-june-2024-feed-incident.md)).
- **Öffentliche Störungs-Feeds** (RSS 2.0 und Atom, [ADR-0036](./docs/adr/0036-disruption-feeds.md)): ausgerollt, das Frontend verlinkt sie.
- **Wartung**: interaktives Menü `oeffi-cli`, Abfahrten auch ohne Redis im Prozess zwischengespeichert ([ADR-0021](./docs/adr/0021-optionaler-redis-cache.md)).

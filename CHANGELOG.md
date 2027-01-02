# Changelog

Versionen entsprechen den Release-Tags `vX.Y.Z`. Die Version in `package.json` und `openapi/openapi.json` setzt der Release-Workflow (`.github/workflows/release.yml`, „Run workflow“ mit `bump`), nicht dieser Eintrag.

## Unveröffentlicht

### Neu

- **`GET /v1/journeys`**: jede Teilstrecke hat `path`, die Strecke der Fahrt oder des Fußwegs für eine Karte. Fußwege aus tief oder hoch liegenden Stationen haben `exit` mit der Straße, auf die der Ausgang führt, soweit die Quelle es angibt (ADR-0056). Additiv.
- **Startskripte für die Importe**: `deploy/cron/run-frequent-imports.sh` und `deploy/cron/run-daily-imports.sh`, auch im Release-ZIP. Der häufige Lauf bricht nach 240 Sekunden ab, damit ein hängender Import die folgenden nicht blockiert. In v2.11.0 fehlen die Skripte im ZIP.

### Behoben

- **Import von Liniennetz und Haltestellen übersteht längere Aussetzer der Quelle**: Antwortet der Dienst der Stadt Wien mit Fehlern, verteilt der tägliche Import seine Versuche jetzt auf rund zweieinhalb Minuten statt auf wenige Sekunden. Klappt es trotzdem nicht, steht der Grund im Log.
- **`GET /v1/map` antwortet bei unveränderten Daten wieder mit 304**: Durch die Komprimierung wird das `ETag` schwach (`W/"…"`), die Route verglich es aber zeichengenau. So kam bei jeder Nachfrage die ganze Antwort (rund 355 kB). Das `ETag` ist jetzt von Anfang an schwach, und die 304 trägt wie die 200 `Vary: Accept-Encoding`.

### Intern

- Abhängigkeiten auf den neuesten Stand innerhalb ihrer Hauptversion gebracht, darunter Hono 4.13.28, `@hono/zod-openapi` 1.8, redis 6.4 und mysql2 3.27. pnpm 11.29.2. Kein Vertragswechsel.

## v2.11.0 – 2026-12-31

Release mit `bump: minor`.

### Neu

- **Repository öffentlich**: Quellcode unter AGPL-3.0 (`LICENSE`, `NOTICE.md`), Meldeweg für Sicherheitslücken (`SECURITY.md`), README auf Deutsch und Englisch, Copyright-Header in den Quelldateien.
- **Docker**: allgemeines `Dockerfile`, dazu `docker compose --profile app up` für API, Datenbank und Redis. Der Betrieb ohne Docker bleibt gleich. Anleitung: `docs/DEPLOYMENT.md`.
- **Soll-Fahrplan aus GTFS** (ADR-0055): täglicher Import der Fahrpläne der Wiener Linien und der ÖBB (nur Fahrten mit Halt in Wien oder an Badner-Bahn-Stationen), gespeichert als Fahrtmuster mit Versionswechsel in einer Transaktion. Bedingter Download (ETag/Last-Modified), keine Aktivierung bei abgeschnittener, abgelaufener oder deutlich kleinerer Datei, Warnung in `source_status` vor Ablauf. Neue Quellen `timetable_wiener_linien`, `timetable_oebb`.
- **`GET /v1/stations/{id}/timetable`**: geplante Abfahrten einer Station (`from`, `duration_minutes`, `limit`, `operator`), je Abfahrt Linie, Richtung, Steig/Gleis, bei ÖBB `train_number` und `via` (nächste Halte), dazu `coverage` je Betreiber mit `covers_requested_day`. Additiv, `/v1/stations/{id}/departures` bleibt unverändert.
- **Swagger-Oberfläche** unter `/docs`, Vertrag unter `/openapi.json`, hinter dem Schalter `API_DOCS_ENABLED` (Standard aus). Wird von der API selbst ausgeliefert, ohne fremde Server. „Try it out“ nur für GET. Kein Vertragswechsel.

### Geändert

- **Übersetzung**: `AZURE_TRANSLATOR_ENDPOINT` hat jetzt die allgemeine Azure-Adresse als Standard. Wer eine eigene Domain der Ressource nutzt, trägt sie ein.
- **Bestätigungen**: Gespeichert wird statt eines einfachen Hashes der IP-Adresse ein Hash mit zufälligem Schlüssel, der nur im Speicher des Prozesses liegt. Abgelaufene Einträge werden bei jeder Bestätigung gelöscht (ADR-0012).

### Behoben

- **Stationsnamen auch in englischen Titeln unübersetzt**: Der Schutz der Stationsnamen (Policy 2) galt bisher nur für den Text der Meldung, nicht für Titel und Verlaufstexte. „U6: Neue Donau, kein Halt Richtung Floridsdorf“ wurde so zu „U6: New Danube, …“. Titel und Verlaufstexte mit einem Stationsnamen gehen jetzt mit geschütztem Namen an den Translator. Bestehende Übersetzungen bleiben, wie sie sind; einzelne lassen sich mit `translations retranslate` neu erzeugen. Keine Migration, kein Vertragswechsel.

## v2.10.0 – 2026-12-11

Release mit `bump: minor`. Kein Vertragswechsel der öffentlichen API. Passendes Frontend: `oeffi-at/web` v2.6.0.

### Neu

- **Rohe Feed-Meldung je Version** (#101, ADR-0052): neue Spalte `disruption_versions.raw` (`jsonb`), nie in der öffentlichen API; `prune-raw-versions` leert sie nach 365 Tagen. **Migration** `20261205140000_disruption_versions_raw`.
- **Migrationen** `20261205150000_admin_app` und `20261205160000_incident_locked`: legen Tabellen und eine Spalte an, die nicht genutzt werden.

### Behoben

- **`PUBLIC_API_URL` mit Default** (#104): Ohne die Variable konnte der `rel="self"`-Link der Feeds mit `http://` beginnen. Sie hat jetzt wie `PUBLIC_SITE_URL` einen Default (`https://api-next.öffi.at`).

## v2.9.1 – 2026-12-05

Release mit `bump: patch`, kein Vertragswechsel, keine Migration.

### Behoben

- **`assign-incidents` hing im Backlog** (#102): Die Kandidatensuche verglich jede WL-Ereignisnummer per Regex mit allen Referenzen (Nummern × Referenzen) und wurde bei großem Bestand nicht fertig. Jetzt Gleichheit auf der Stammnummer (Hash-Join), gleiches Ergebnis; lokal 20.000 Meldungen in unter 1 s. Betrifft auch jeden Importlauf.

## v2.9.0 – 2026-12-05

Release mit `bump: minor`. Passendes Frontend: `oeffi-at/web` v2.6.0 (braucht die neuen Pfade dieses Releases).

### Neu

- **`GET /v1/overview`** (#99, ADR-0051): schlanke aktive Meldungen, Linien, Kontext und globale Hinweise in einem Abruf, schwaches ETag mit 304; ETag/304 auch auf `GET /v1/disruptions` und `GET /v1/lines`. Prozess-Memo ohne Redis.
- **Vorfälle über die WL-Ereignisnummer** (#96, ADR-0047): Meldungen mit derselben Nummer (auch `-F…`-Folgemeldungen) gehören zu einem Vorfall, auch bei anderer Startminute; Ursachen-Wortschatz erweitert. Die Statistik zählt einen Vorfall einmal. CLI `assign-incidents` gruppiert den Altbestand.
- **Aktionen** (#97, ADR-0050): Tabelle `campaign_titles` nach normalisiertem Titel, Feld `is_campaign`, CLI `mark-campaign` (auch im Wartungsmenü). Aktionen zählen nicht in Statistik und Feeds (#99).
- **Slug v3** (#100, ADR-0051): neue Meldungen heißen `<erste-linie>-<datum-erste-sichtung>-<code>`, alte bleiben. Teilindex auf den Code.
- **`/v1` konsolidiert** (#100, ADR-0054): `/v1/stations…` und `/v1/lines/{line}/route`; die alten `/v1/monitor/…`-Pfade bleiben bis 2027-03-31 als Alias mit `Deprecation`/`Sunset`/`Link`-Header. `GET /v1/disruptions` kennt `station_id` und `type`, `category_id` ist deprecated. `kind_meta` ist Vertragsbestandteil.
- **Wartungsmenü** `oeffi-cli` (#100): lädt die Konfiguration selbst, zeigt den Status beim Start, neuer Punkt „Störung untersuchen“.

### Geändert

- **Zusammenfassen** (#95): gleichzeitige wortgleiche Hinweise und Hinweise ohne Meldung werden gruppiert (`stop_notice.group`).
- **Feed-Bereinigung** (#97): Ende vor Beginn wird beim Lesen ignoriert, Testmeldungen werden nicht importiert.

### Sicherheit

- Security-Header auf jeder Antwort, strengere Prüfung der Textsuche, einstellbare Zeitgrenze je SQL-Anweisung (`DB_STATEMENT_TIMEOUT_MS`), CI nur mit Leserechten (#98).

## v2.8.6 – 2026-11-26

Release mit `bump: patch` (kein Vertragswechsel, in `openapi/openapi.json` ändert sich nur die Beschreibung von `GET /v1/monitor/stations`). Passendes Frontend: `oeffi-at/web` v2.5.6.

### Geändert

- **Haltestellensuche toleranter** (#94, ADR-0049): Die Haltestellen in Baden heißen in den Daten der Wiener Linien nur `Josefsplatz`, `Viadukt`, `Leesdorf`, `Melkergründe` und `Landesklinikum` (Gemeinde `Baden bei Wien`); „baden“ fand sie nicht. Jetzt muss jedes Wort der Anfrage im Namen stehen oder die Gemeinde beginnen. Die Gemeinde `Wien` allein zählt nicht als Treffer. Groß-/Kleinschreibung, Umlaute (ä/ae/a), ß/ss und Satzzeichen spielen keine Rolle; Treffer, deren Name mit der Anfrage beginnt, stehen vorne. Neuer Cache-Schlüssel `search:v2:…` aus den normalisierten Wörtern.

## v2.8.5 – 2026-11-26

Release mit `bump: patch` (kein Vertragswechsel, `openapi/openapi.json` bleibt gleich). Passendes Frontend: `oeffi-at/web` v2.5.5.

### Behoben

- **Badner Bahn: Abfahrten und ein Linienname** (#92, ADR-0048): WL schreibt die Badner Bahn mal `LB`, mal `WLB`. Der Adapter vereinheitlicht auf `WLB` (Abfahrtsmonitor-Verzeichnis, `relatedLines` in Störungen und News, Echtzeit-Monitor). Abfahrten werden den Steigen zusätzlich über die WL-Linien-ID zugeordnet; vorher fiel jede Badner-Bahn-Abfahrt weg. Die Linie bekommt damit Mode `badner_bahn` und ihre Farbe.
- **Gesperrter Steig legt die Haltestelle nicht mehr lahm** (#91): Liefert WL für einen Steig `departures` ohne (oder ohne gültige) `departure`-Liste, etwa an der U6 Neue Donau bei gesperrtem Bahnsteig, gilt er als Steig ohne Abfahrten. Vorher galt die ganze Haltestelle als „Schnittstelle nicht erreichbar“. Der Client loggt außerdem, warum ein WL-Abruf scheitert (HTTP-Status, kein JSON, unerwartete Struktur mit WL-`messageCode`).

## v2.8.4 – 2026-11-25

- **Aktionsmeldungen bündeln** (#90): Setzt WL einen neuen Text auf viele Anzeiger-Slots, die vorher je einen beendeten Hinweis trugen, entsteht daraus eine Störung statt einer je Slot (am 2026-11-25 rund 76 Slots).

## v2.8.3 – 2026-11-21

- **Vorfälle** (#89, ADR-0047): Mehrere gleichzeitig laufende Meldungen eines Ereignisses hängen unter einem Vorfall. Additiv im Vertrag: `Disruption.incident`, `GET /v1/disruptions?group=incident`; `related` ohne Mitglieder desselben Vorfalls; die Statistik zählt Vorfälle. Migration `20261120120000_incidents`, Wartungs-CLI `assign-incidents` für den Altbestand.

## v2.8.2 – 2026-11-20

- **Phasen eines Vorfalls zu einer Störung zusammenlegen** (#87, ADR-0040 Nachtrag): Eine beendete Phase wandert in die weiterlaufende Störung, alte Slugs leiten per 301 weiter. Wartungs-CLI `merge-incident-phases` für den Altbestand.

## v2.8.1 – 2026-11-20

- **Übersetzungen neu anstoßen** (#86): `translations retranslate --id <id> | --disruption <public_id>` übersetzt den gespeicherten Quelltext mit der aktuellen Policy neu (Dry-Run, `--force` schreibt); auch im interaktiven Assistenten.

## v2.8.0 – 2026-11-20

Release mit `bump: minor` (neue, additive Felder im API-Vertrag). Passendes Frontend: `oeffi-at/web` v2.5.0.

### Neu

- **Aufzugswartung und Aufzugsstörung unterscheiden** (#81, ADR-0046): neues Feld `elevator_notice` (`maintenance` | `outage` | `null`) in Liste, Detail und Monitor, abgeleitet aus der Quellkategorie.
- **Wortgleiche Folgemeldungen fortsetzen** (#84, ADR-0024 Nachtrag): Täglich wortgleich neu ausgestellte Haltestellenhinweise setzen ihre Störung fort, statt jeden Tag eine neue anzulegen.
- **Zugehörige Meldungen lesbarer** (#84, ADR-0040 Nachtrag): aktive vor beendeten, Wiederholungen zusammengefasst; neue Felder `repeat_count`, `relation` und `is_stop_notice`.
- **Wartungs-CLI** `merge-word-identical-follow-ups` (#84): legt bestehende Ketten wortgleicher Folgemeldungen in die älteste Störung (Dry-Run, `--force` schreibt).

### Behoben

- **Ende bei Wiederaufnahme** (#80, ADR-0035 Nachtrag): Eine `resume_time`, die nicht nach dem Beginn liegt, gilt nicht mehr als Ende („19:23 bis 19:23“ wird zu „Dauer unbekannt“).
- **Stationsnamen nicht übersetzen** (#80): Translation-Policy-Version 2 schützt Stationsnamen im HTML-Text vor der Übersetzung („Schottentor“ wurde zu „Bulkhead“).

### Leistung

- **Störungsliste schneller** (#83): Index `disruptions (kind, deleted_at)` und zweistufige Kandidatensuche für zusammenhängende Meldungen; lokal Seite 1 von ~1,2 s auf ~0,15 s.

### Wartung

- Abhängigkeiten aktualisiert, u. a. TypeScript 6, Vitest 5, he 2 (#82).

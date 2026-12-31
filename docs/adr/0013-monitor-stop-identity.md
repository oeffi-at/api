# ADR-0013: Abfahrtsmonitor — eigenes Identitätsmodell, Quellenwahl, Live-Proxy ohne Cache

- **Status**: Accepted
- **Datum**: 2026-08-17

## Nachtrag (2026-12-22): eine Tabelle, zwei Quellen

`monitor_stations` enthält neben den Haltestellen der Wiener Linien auch das österreichweite Verzeichnis der Mobilitätsverbünde ([ADR-0057](./0057-mvo-daten-oesterreich.md)). Die ID bleibt die DIVA; neu sind `source` (`wiener_linien` oder `mvo`), `dhid` und die Gebiete in `station_regions`. Bei gleicher DIVA gewinnt die Zeile der Wiener Linien, der MVO-Import ergänzt dort nur DHID und Bundesland. `monitor_platforms` bleibt bei den Echtzeit-Steigen der Wiener Linien. Alle Lesestellen zeigen bis auf Weiteres nur das Gebiet `wien`.

## Nachtrag (2026-09-19): Quellenwechsel, `rbl` → `stopId`

Die in Entscheidung 1 gewählte Quelle (`data.wien.gv.at/csv/wienerlinien-ogd-{haltestellen,
steige,linien}.csv`) erwies sich als seit 2020-01-10 eingefroren und wird durch die
tatsächlich aktuell gepflegte Quelle unter `wienerlinien.at/ogd_realtime/doku/ogd/`
ersetzt — siehe [ADR-0033](./0033-wl-ogd-source-migration.md) für den vollständigen
Befund und die Migration. Entscheidung 2 (eigenes, separates Schema statt Verknüpfung mit
`stops`) bleibt unverändert gültig; Entscheidung 3s `rbl`-Query-Parameter wechselt auf
`stopId` (empirisch derselbe Zahlenraum, siehe ADR-0033 §2) — die drei parallelen
Identitätssysteme aus Entscheidung 2 bleiben bestehen, ADR-0033 ändert daran nichts.

## Nachtrag (2026-09-06): kurzer Cache für die Abfahrtsdaten, nachgerüstet wie vorgesehen

Entscheidung 3 („Live-Proxy ohne Cache") und die zugehörige verworfene Alternative unten („Abfahrtsdaten kurzzeitig cachen … bei Bedarf später nachrüstbar") sind hiermit eingelöst. Zwei der drei damaligen Gegenargumente sind entfallen, seit mit [ADR-0021](./0021-optionaler-redis-cache.md) ein optionaler geteilter Store existiert: es gibt keine neue Infrastruktur mehr zu rechtfertigen, und die Invalidierung ist keine eigene Logik, sondern schlicht eine sehr kurze TTL.

**Entscheidung:** `GET /v1/monitor/stations/{id}/departures` liegt hinter einem Cache mit 15 Sekunden TTL (`CACHE_TTL_MONITOR_DEPARTURES_SECONDS`, `0` schaltet ihn ab; ohne konfiguriertes Redis passiert ohnehin nichts). Wiener Linien aktualisiert seinen Feed etwa alle 30 Sekunden — die Anzeige wird dadurch nicht spürbar älter, die Last gegen deren Live-API bei mehreren Betrachtern derselben Haltestelle aber deutlich kleiner. Das dritte damalige Gegenargument (Konsistenz zwischen den Steigen einer Haltestelle) bleibt gewahrt, weil die gesamte Antwort einer Haltestelle als **ein** Eintrag gecacht wird, nicht je Steig.

**Nicht gecacht wird ein Fehlschlag**: liefert Wiener Linien nichts, ist das genau der Zustand, den man beim nächsten Versuch neu prüfen will. Ebenso unverändert bleibt Entscheidung 3s eigentlicher Kern — es werden weiterhin **keine** Abfahrtsdaten persistiert oder historisiert (Punkt unter „Konsequenzen"); ein Eintrag mit 15 Sekunden Lebensdauer ist keine Historie.

Der Live-Abruf behält außerdem sein `maxRetries: 0` (ADR-0019): der Cache ändert nichts daran, dass ein einzelner Fehlversuch sofort als solcher durchgereicht wird.

## Kontext

Über die im ursprünglichen Rebuild-Plan unter „Spätere Phasen" gelisteten Punkte hinaus kommen **Abfahrtsmonitor** und **Statusseite** dazu, zunächst beschränkt auf Wiener Linien — ÖBB und andere Betreiber bieten keine vergleichbare Echtzeit-Abfahrts-API.

RBL (Rechnergesteuertes Betriebsleitsystem — die numerische Haltestellen-/Steig-ID, die Wiener Linien' Echtzeit-Monitor-API benötigt) existiert an keiner Stelle im neuen Backend: `stops` (Phase 5, Modul 3, ADR-0011) trägt keine RBL-Spalte, die dort verwendete WFS-Quelle (`OEFFHALTESTOGD`) hat kein RBL-Feld, und Legacys `wl_platform.rbl` wurde nie migriert.

Drei konkrete CSV-Quellen (`wienerlinien-ogd-{haltestellen,steige,linien}.csv`) wurden live verifiziert. Zusätzlich live geprüft und **verworfen**: der WFS-Feed `HALTESTELLEWLOGD` (von Legacy genutzt) liefert tatsächlich nur `{OBJECTID, BEZEICHNUNG, WL_NUMMER, SE_ANNO_CAD_DATA}` — kein RBL-Feld. `wienerlinien-ogd-steige.csv` ("Steige" = Bahnsteige) ist die einzige der geprüften Quellen, die pro Zeile einen `RBL_NUMMER` führt.

## Entscheidungen

### 1. Quellentrio: `haltestellen.csv` + `steige.csv` + `linien.csv`

- `wienerlinien-ogd-haltestellen.csv`: eine Zeile pro Haltestellenbereich (`HALTESTELLEN_ID;TYP;DIVA;NAME;GEMEINDE;GEMEINDE_ID;WGS84_LAT;WGS84_LON;STAND`).
- `wienerlinien-ogd-steige.csv`: eine Zeile pro Bahnsteig+Richtung (`STEIG_ID;FK_LINIEN_ID;FK_HALTESTELLEN_ID;RICHTUNG;REIHENFOLGE;RBL_NUMMER;BEREICH;STEIG;STEIG_WGS84_LAT;STEIG_WGS84_LON;STAND`) — trägt als einzige Quelle `RBL_NUMMER`; `FK_HALTESTELLEN_ID` korreliert zu `haltestellen.csv`s `HALTESTELLEN_ID`.
- `wienerlinien-ogd-linien.csv`: nur zur Auflösung von `FK_LINIEN_ID` auf einen Anzeigenamen (z. B. „77A") beim Import — keine eigene persistierte Linien-Tabelle dafür, siehe Entscheidung 3.

`HALTESTELLEWLOGD` (WFS) wird **nicht** verwendet — kein RBL-Feld, siehe Kontext.

### 2. Eigenes Schema (`monitor_stations`/`monitor_platforms`) statt Erweiterung von `stops`/`stop_lines`

Es existieren im neuen Backend nach dieser Aufgabe **drei** unabhängige Haltestellen-Identitätssysteme:

1. `stops.external_id` — WFS `OBJECTID` (Phase 5, Modul 3, ADR-0011).
2. `monitor_stations.id` — Wiener Linien' eigene `HALTESTELLEN_ID` (`haltestellen.csv`).
3. `monitor_platforms.id` — `steige.csv`s eigene `STEIG_ID`.

Eine Korrelation zwischen (1) und (2)/(3) existiert in keiner der geprüften Quellen als expliziter Fremdschlüssel (nur Name/Koordinaten wären verfügbar, beides keine stabile, garantiert eindeutige Kennung). Konsistent mit dem Projektprinzip „nie erfundene Schnittstelle" wird **keine** Fuzzy-Korrelation per Name/Koordinate gebaut — stattdessen ein bewusst separates, in sich konsistentes Schema (`monitor_stations`, `monitor_platforms`), das ausschließlich innerhalb der drei genannten CSVs referenziert. Eine echte Verknüpfung zu `stops` bliebe ein separater, eigens zu beauftragender Folgeauftrag, falls künftig ein Bedarf entsteht (z. B. RBL-Badges auf der Karte) — hier nicht Teil des Scopes.

`monitor_platforms.line_name` wird beim Import aus `linien.csv` denormalisiert statt über einen Fremdschlüssel auf die bestehende `lines`-Tabelle (Phase 2, Schlüssel `operator_id`+`name`) aufgelöst — die bestehende `lines`-Tabelle dient dem Störungs-/Kartenanwendungsfall und ihre Identität (Betreiber+Name) ist für den reinen Anzeigezweck hier nicht nötig; eine zweite Fremdschlüsselbeziehung hätte keinen zusätzlichen Nutzen gebracht.

### 3. Live-Proxy ohne Cache für Abfahrtsdaten

`GET /v1/monitor/stations/{id}/departures` fragt Wiener Linien' Echtzeit-API (`ogd_realtime/monitor?rbl=...`) bei **jedem** Request frisch ab und persistiert das Ergebnis nie. Live verifiziert: mehrere `rbl`-Query-Parameter in einem Request liefern mehrere `monitors[]`-Einträge (`?rbl=4911&rbl=4906` → 2 Monitore) — dadurch werden alle Bahnsteige einer Haltestelle mit einem einzigen Upstream-Request bedient, statt einem Request pro Steig.

Im Gegensatz dazu wird der **statische** Haltestellen-/Steig-Verzeichnis-Import (`monitor_static`, dieselbe CSV-Trias) wie jeder andere Static-Data-Import (ADR-0011) niedrigfrequent per Job aktualisiert und in `monitor_stations`/`monitor_platforms` persistiert — Abfahrtszeiten selbst sind naturgemäß sekundengenau und würden durch jede Zwischenspeicherung sofort veralten.

Da dieser Endpoint (anders als andere GET-Endpoints) bei jedem Aufruf einen echten externen Request auslöst, ist er über den bestehenden Rate-Limiter (`platform/security/rate-limiter.ts`, Phase 5 Modul 4-Präzedenzfall) auf 30 Requests/60s pro Client-IP begrenzt (Missbrauchs-/Kostenschutz gegenüber Wiener Linien' Infrastruktur).

Nichterreichbarkeit der Upstream-API wird fail-closed als `404` beantwortet (nicht `502`/`503`, konsistent mit der Behandlung „Haltestelle unbekannt" — aus Client-Sicht ist „keine Abfahrten verfügbar" in beiden Fällen dieselbe Aussage) statt veralteter oder erfundener Daten. Live unter Lastbeobachtung bestätigt: ein einzelner transienter Ausreißer der echten Wiener-Linien-API innerhalb einer schnellen Anfragefolge wurde korrekt als `404` beantwortet, kein Absturz, keine Fantasiedaten.

### 4. `bigint`→`integer`-Korrektur (dokumentierter Befund)

Die Migration nutzte ursprünglich `bigint` für `monitor_stations.id`/`monitor_platforms.id`/`monitor_platforms.station_id`, aus Vorsicht gegenüber möglicherweise großen WL-eigenen numerischen IDs. Nach echtem Importlauf (1959 Haltestellen, 7362 Steige) zeigte die Live-Antwort von `GET /v1/monitor/stations?q=...` `"id": "1085621741"` als JSON-**String** statt als Zahl, obwohl das Zod-Schema `id: z.number()` deklariert — Ursache: der `pg`-Treiber liefert `bigint`-Spalten standardmäßig als JS-String (zur Vermeidung stiller Präzisionsverluste jenseits von `Number.MAX_SAFE_INTEGER`), und `@hono/zod-openapi`s `c.json()` validiert/coerciert die Ausgabe nicht gegen das Schema. Die real importierten Maximalwerte (`MAX(monitor_stations.id)` = 1.439.981.569, `MAX(monitor_platforms.id/.station_id)` = 1.501.974.026/1.439.981.569) liegen deutlich unter Postgres' `integer`-Maximum (2.147.483.647) — alle drei Spalten wurden auf `integer` korrigiert, Migration neu ausgeführt, Re-Import verifiziert (`id`/`rbl` sind jetzt echte JSON-Zahlen).

## Nicht-Ziel dieser Aufgabe

- Keine Verknüpfung zu `stops`/`stop_lines` (siehe Entscheidung 2) — bleibt ein möglicher Folgeauftrag.
- Keine Persistierung/Historisierung von Abfahrtsdaten — reiner Live-Proxy (Entscheidung 3).
- ÖBB/andere Betreiber: keine vergleichbare Echtzeit-API vorhanden, daher explizit nicht Teil dieser Aufgabe.

## Konsequenzen

- Positiv: rein additiv — keine Änderung an Phase-2/3/4/5-Code oder -Tabellen.
- Positiv: Live-Proxy-Design hält die Abfahrtsdaten immer aktuell, ohne eine neue Cache-Invalidierungslogik einzuführen.
- Negativ: drei parallele Haltestellen-Identitätssysteme im Backend (siehe Entscheidung 2) — für zukünftige Arbeit an der Karte/Störungsverknüpfung zu beachten, hier bewusst dokumentiert statt stillschweigend in Kauf genommen.
- Offen: keine RBL-Badges/Anzeige auf der bestehenden Karte (`/v1/map`) — wäre ein separater Folgeauftrag mit echter Korrelationslogik.

## Alternativen

- **Fuzzy-Korrelation `stops`↔`monitor_stations` per Name/Koordinate**: verworfen — keine garantiert eindeutige, stabile Kennung verfügbar; widerspricht dem Projektprinzip „nie erfundene Schnittstelle".
- **`HALTESTELLEWLOGD`-WFS als Quelle**: verworfen — live verifiziert ohne RBL-Feld, für den Zweck ungeeignet.
- **Abfahrtsdaten kurzzeitig cachen (z. B. 10–20s TTL)**: verworfen für den ersten Schritt, 2026-09-06 umgesetzt (siehe Nachtrag oben) — bei stündlich wenigen Anfragen pro Haltestelle kein spürbarer Vorteil, dafür zusätzliche Komplexität (Cache-Invalidierung, Konsistenz zwischen Steigen einer Haltestelle); bei Bedarf später nachrüstbar.

## Nachtrag 2026-11-06: Rate-Limit zählt nur Cache-Misses

Das Limit für `GET /v1/monitor/stations/{id}/departures` und `/disruptions` (zuvor ein gemeinsamer Zähler, 30 Requests/60 s pro Client-IP) zählte auch Cache-Treffer. Die Seite `/widgets` bettet mehrere Anzeigen derselben Station ein und lief dadurch schon nach ein bis zwei Reloads in 429, obwohl alle Anfragen aus dem Cache beantwortet worden wären. Neu:

- Das Limit wird erst im Cache-Producer geprüft, zählt also nur Anfragen, die Datenbank oder Wiener-Linien-Upstream belasten. Ohne Redis ist jede Anfrage ein Miss; das Verhalten bleibt dort wie bisher, nur mit dem neuen Wert.
- Getrennte Zähler je Endpunkt (`monitor-departures`, `monitor-disruptions`), je 60 Requests/60 s.
- `GET /v1/monitor/stations/{id}/disruptions` überspringt die COUNT-Abfrage (`DisruptionListFilter.skipTotal`), da die Antwort nur über `items.length` paginiert.

Der öffentliche Vertrag (`openapi/openapi.json`) ändert sich nicht.

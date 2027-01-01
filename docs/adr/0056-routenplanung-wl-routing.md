# ADR-0056: Routenplanung über das Open-Data-Routing der Wiener Linien

- Status: Proposed
- Datum: 2026-12-19

## Kontext

Ziel (2026-12-18): eine Verbindungssuche („Routing-Service“) anbieten. Die ROADMAP führte Routenplanung bisher unter „Later / Ideas“.

Rahmen:

- Die API läuft als ein schlanker Node-Prozess. Fertige Routenplaner wie OpenTripPlanner oder MOTIS bräuchten einen eigenen, deutlich größeren Dienst.
- Die Wiener Linien nennen auf ihrer Open-Data-Seite (`https://www.wienerlinien.at/open-data`) „Routing“ ausdrücklich unter den freien Daten: CC BY, kein API-Key.

Live geprüft 2026-12-18/19 (`https://www.wienerlinien.at/ogd_routing/XML_TRIP_REQUEST2?outputFormat=JSON`, EFA, Server `VOR-OGD02-PR`):

- Start/Ziel als Haltestelle über die WL-DIVA (`type_*=stopID`, `60201198`) oder als Koordinate (`type_*=coord`, `lon:lat:WGS84[dd.ddddd]`). Jeder Halt bringt DIVA, DHID (`at:49:1198`), Koordinaten und Steig/Gleis (`platformName`).
- Antwortzeit laut `calcTime` 130–240 ms, vier Verbindungen je Anfrage, eine davon kann kurz vor der gewünschten Zeit liegen.
- **Keine Echtzeit**: `rtTime` ist an allen Testtagen eine Kopie der Sollzeit, `mode.realtime` immer `0`, `depValid` immer `0`, auch für Fahrten am selben Tag.
- **Nur Verbundverkehr im VOR-Gebiet**: U-Bahn, Straßenbahn, Bus, S-Bahn. ÖBB-Regional- und Fernzüge (REX, CJX, Railjet, WESTbahn) fehlen, auch mit `lineRestriction=0/400/401/403` oder `inclMOT_*`. Hauptbahnhof → St. Pölten ergibt U1/U4/S40 (2:25 h), → Wiener Neustadt nur S80. Graz findet der Stopfinder nicht.
- Unbekannte Haltestelle: kein `trips`, dafür `origin.message` mit `code -2000`.
- Eine Dokumentation, Nutzungsgrenzen oder eine Zusage zur Verfügbarkeit wurden nicht gefunden.

## Entscheidung

1. **Keine eigene Routenberechnung.** Die Schnittstelle der WL ist offiziell angeboten, ein eigener Algorithmus wird nicht gebraucht.
2. **Neues Modul `modules/journeys`** mit dem provider-unabhängigen Modell (`domain/journey.ts`: Verbindung, Teilstrecken als Fahrt oder Fußweg, Zwischenhalte) und der Capability `JourneyPlanner` (ADR-0002).
3. **Provider `providers/wiener-linien/routing-client.ts` + `routing-mapping.ts`.** Aufruf nur über `safeFetchWithOutcome` (Host-Allowlist, Timeouts, Byte-Deckel), ohne Retries, weil er je Nutzeranfrage läuft (wie der Abfahrtsmonitor, ADR-0013). Die Antwort wird mit Zod geprüft; ein nicht passendes Gerüst oder eine unlesbare Verbindung ergibt „nicht verfügbar“, nie eine halbe Liste.
4. **Echtzeit nur, wenn die Quelle sie meldet** (`mode.realtime = "1"`); sonst `timeReal = null`, nie die kopierte Sollzeit.
5. **Verkehrsmittel aus `mode.product`**, weil `mode.type` im VOR-Netz nicht den üblichen EFA-Nummern folgt. Liniennamen wie im Abfahrtsmonitor (`LB` → `WLB`, ADR-0048), „Wien “ vor Zielen fällt weg. Betreiber aus `mode.diva.operator` (`wiener-linien`, `oebb`, sonst null).
6. **Datenschutz:** Start und Ziel werden von der API weder geloggt noch gespeichert (die Zugriffsprotokolle des Webhosters enthalten die Adresse mit Query). Koordinaten gehen auf 4 Nachkommastellen gerundet (~10 m) an die WL.

7. **Öffentlicher Vertrag `GET /v1/journeys`** (additiv, Nachtrag 2026-12-20, Plan T2): `from_station`, `to_station` (unsere Stations-IDs wie bei `GET /v1/stations/{id}`, auch alte IDs), `time` (Standard jetzt, auf die Minute abgerundet), `arrive_by`. Die API schickt die DIVA aus `monitor_stations.diva` an die Quelle und übersetzt die DIVAs der Antwort zurück in `station_id` (ausgeblendete und gelöschte Haltestellen ergeben `null`). Verbindungen, die vor `time` abfahren (mit `arrive_by` nach `time` ankommen), fallen weg: EFA legt eine frühere Verbindung dazu, nachts auch Stunden früher. Jede Teilstrecke hat `type` `transit` oder `walk`, Umstiegswege sind eigene `walk`-Teilstrecken. Fehler: 400 (ungültig, Start = Ziel), 404 (Haltestelle unbekannt, bei uns oder bei der Quelle), 429, 503 `upstream_unavailable`. Cache 30 s je Start, Ziel, Minute und Richtung; eigenes Rate-Limit 20 Suchen je Minute und Client. Neuer OpenAPI-Tag `Journeys`, Konfiguration `WL_ROUTING_BASE_URL`.
8. **Störungen je Fahrt** (additiv, Nachtrag 2026-12-20, Plan T3): Jede Teilstrecke hat `disruption_ids`, die Störungen selbst stehen einmal in `data.disruptions` (Form von `GET /v1/overview`, ADR-0051). Geladen wird mit einer Abfrage je Suche: aktive und angekündigte Meldungen der Wiener Linien (`lifecycle` active+planned) auf den Linien der WL-Fahrten, Ort aufgelöst wie überall (ADR-0027). Zugeordnet wird nur, was sicher passt (`modules/journeys/domain/leg-disruptions.ts`): gleiche Linie; linienweit oder eine betroffene Haltestelle liegt auf der Fahrt; `unresolved` nie; Aufzüge nur an Ein- und Ausstieg, ohne Haltestelle nie (wie `stationScopePredicate`); die Meldung gilt während der Fahrt (Aufzugsstörung: Zeiten sind ein Reparaturfenster und zählen nicht, Aufzugswartung: ihr Fenster); keine Kampagnen (ADR-0050). Fahrten anderer Betreiber bleiben ohne Störungen. Cache-Schlüssel `journeys:v2`.
9. **Adresse und Standort** (Nachtrag 2026-12-20, Plan T4): Je Seite entweder `*_station` oder `*_lat`+`*_lon` (WGS84, innerhalb Österreichs), sonst 400. Koordinaten werden schon in der Route auf 4 Nachkommastellen gerundet, damit Cache-Schlüssel und Anfrage an die WL denselben Wert tragen. `data.from`/`data.to` haben jetzt `type` (`station`/`coordinate`), `lat`/`lon`, und `id`/`name`/`municipality` sind bei Koordinaten `null`; das ist eine Änderung am Vertrag aus Nachtrag 7, vertretbar, weil das Frontend den Endpunkt noch nicht nutzt. Den Namen, den EFA einer Koordinate gibt, reichen wir nicht weiter: live 2026-12-20 nannte er für Mariahilfer Straße 10 den falschen Bezirk. Cache-Schlüssel `journeys:v3`. Neu `GET /v1/places?q=` (3–100 Zeichen) über `XML_STOPFINDER_REQUEST` mit `anyObjFilter_sf=14`: Haltestellen (mit unserer `station_id`, sonst `null`), Straßen, Adressen, je mit Koordinaten, höchstens zehn, beste zuerst. Sehenswürdigkeiten kennt der Server nicht. Cache 5 min (Schlüssel aus dem Hash des Suchtexts), Rate-Limit 60 je Minute und Client. Ziele außerhalb des VOR-Gebiets ergeben eine leere Liste.
10. **Betrieb** (Nachtrag 2026-12-20, Plan T5): Schalter `ROUTING_ENABLED`, Standard `false`; aus heißt `503 routing_disabled` ohne Aufruf der Quelle, in `/v1/context` steht die Quelle dann auf `disabled`. Quellenstatus `routing_wiener_linien` nach jeder echten Anfrage (`ok`/`error`, eine unbekannte Haltestelle ist `ok`), wie `monitor_realtime` ohne Ablauffrist und ohne Cron-Mail, weil nur Suchen ihn speisen. Rate-Limits wie in Nachtrag 7 und 9, ohne Redis je Prozess.
11. **Strecke und Ausgang je Teilstrecke** (additiv, Nachtrag 2027-01-01): `legs[].path` ist die Strecke als Liste von `[lon, lat]` aus EFA `path` (Umstiegswege: `interchange.path`), für Karten in App und Website. `legs[].exit` (`street`, `lat`, `lon`) sagt bei Fußwegen, die nicht auf Straßenhöhe beginnen, wo sie die Straße erreichen: der erste Schritt auf Ebene 0 in `turnInst`, mit dem Namen der ersten Straße, bevor der Weg die Ebene 0 wieder verlässt. Beginnt der Weg auf Ebene 0 oder fehlt eine Ebene, gibt es keinen Ausgang. Offizielle Bezeichnungen der Ausgänge haben wir als offene Daten nicht gefunden, und nicht jede Haltestelle ist mit Ebenen erfasst. Beide Felder sind `null`, wenn die Quelle nichts Lesbares liefert; die Verbindung bleibt. Cache-Schlüssel `journeys:v4`.

## Folgen

- Fernzüge fehlen in den Ergebnissen. Wie sie dazukommen, ist offen (Plan, Frage 3).
- Fällt die Schnittstelle aus oder ändert sie ihr Format, gibt es keine Verbindungen; die Seite muss das klar sagen.

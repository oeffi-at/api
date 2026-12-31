# ADR-0023: Abfahrtsmonitor — Störungsmeldungen nach Haltestelle statt nur nach Linie

- **Status**: Accepted
- **Datum**: 2026-09-09

## Kontext

Fehlermeldung: auf der Abfahrtsmonitor-Seite (`oeffi-at/web`,
`/abfahrtsmonitor?station=...`) werden Störungsmeldungen zur angezeigten Haltestelle
ausgegeben, die tatsächlich nur eine der dort verkehrenden Linien betreffen — z. B. eine
Aufzugsstörung am Stephansplatz, obwohl gerade die Abfahrten vom Praterstern angezeigt
werden. Beide Haltestellen liegen auf der U1, die Meldung betrifft aber einen konkret
anderen, physischen Ort.

Ursache im Frontend: `abfahrtsmonitor/+page.svelte`s `loadDisruptionAlerts()` ruft
`GET /v1/disruptions?status=active&line_ids=...` mit den IDs aller an der Haltestelle
verkehrenden Linien auf — das ist die einzige Filtermöglichkeit, die die API vor dieser
Aufgabe bot. Es gab keinen haltestellenscharfen Filter.

Das ist keine neue Erkenntnis: [ADR-0011](./0011-static-data-scope-and-map-endpoint.md)
hält bereits fest, dass Wiener Linien' Störungsfeed pro Meldung ein `relatedStops`-Feld
liefert, das der Import zwar nach `provider_meta.relatedStops` übernimmt
(`providers/wiener-linien/mapping.ts`), aber nirgends weiterverwendet — dort ausdrücklich
als "eigener, separater Folgeauftrag" benannt. Diese Aufgabe ist genau dieser Folgeauftrag,
ausgelöst durch den konkreten Bug-Report statt proaktiv begonnen.

**Live verifiziert** (2026-09-09, gegen `https://www.wienerlinien.at/ogd_realtime/trafficInfoList`
und `https://data.wien.gv.at/csv/wienerlinien-ogd-steige.csv`):

- `relatedStops` ist ein Array von **Zahlen**, nicht Strings, wie der bisherige Typ in
  `mapping.ts` fälschlich annahm.
- Diese Zahlen sind **RBL-Nummern**: eine Live-Stichprobe von zehn `relatedStops`-Werten
  (u. a. `4639`, `4936`, `4939`, `4132`, `4135`, `4437`, `4617`, `4651`, `4439`, `4440`)
  wurde vollständig in `wienerlinien-ogd-steige.csv`s `RBL_NUMMER`-Spalte wiedergefunden —
  exakte Übereinstimmung, nicht nur Namensähnlichkeit.
- Dieselbe RBL-Nummer ist bereits das Identitätssystem, das `monitor_platforms.rbl` für den
  Abfahrtsmonitor führt (ADR-0013, Quelle: dieselbe `wienerlinien-ogd-steige.csv`).
- `mapDisruptionsFeed` befüllt `elevatorAttributes` bereits aus genau diesem Feed
  (`info.attributes`) — Aufzugs-/Rolltreppenmeldungen kommen über dieselbe
  `trafficInfoList`-Quelle wie normale Störungen, nicht nur über die separate
  `newsList`-aufzugsservice-Kategorie.

Konkretisierung während der Planung: eine akute, linienweite
Störung (z. B. "U1: Verspätungen wegen technischer Störung", kein `relatedStops` gesetzt)
soll an jeder Haltestelle der Linie sichtbar bleiben — nur Meldungen, die tatsächlich einen
anderen, konkreten Ort benennen, sollen ausgeblendet werden.

## Entscheidung

### 1. Korrelation über RBL (`monitor_platforms.rbl`), nicht über `stops`/WFS

Die in ADR-0011 offengelassene Korrelation wird über RBL gelöst, nicht über `stops.id`
(WFS-`OBJECTID`). Der Unterschied zu der in ADR-0011/0013 verworfenen Idee einer
Name-/Koordinaten-Fuzzy-Korrelation: RBL ist ein exakter numerischer Schlüssel aus
derselben Quelle (`wienerlinien-ogd-steige.csv`), live verifiziert, keine Heuristik nötig.
Die Korrelation zu `stops` (Phase 5, WFS) bleibt weiterhin ein offener, separater
Folgeauftrag — ADR-0011s Aussage dazu ändert sich nicht.

Damit entstehen bewusst **drei** parallele Wege, "Ort" zu einer Störung zu kennen:
`disruption_impacts.precision`/`stops` (Phase 5, weiterhin ungenutzt für WL), `kind_meta.station`
(Freitext-Stationsname bei Aufzugsmeldungen) und jetzt dieser RBL-Filter. Das wird hier
benannt statt stillschweigend in Kauf genommen — eine Vereinheitlichung aller drei wäre ein
eigener, größerer Folgeauftrag.

### 2. Neuer Endpoint statt neuem `/v1/disruptions`-Filter

[ADR-0005](./0005-unified-disruptions-endpoint.md) legt fest: `provider_meta` wird **nie**
Teil des filterbaren, dokumentierten öffentlichen API-Vertrags. Ein neuer Query-Parameter
auf `/v1/disruptions`, der intern nach `provider_meta.relatedStops` filtert, käme dieser
Policy zu nahe — und RBL-Korrelation ist ohnehin Wiener-Linien-/Abfahrtsmonitor-spezifisch
(ADR-0013s bewusst separates Modul), nicht Teil des provider-agnostischen Kernmodells.

Stattdessen: `GET /v1/monitor/stations/{id}/disruptions`, im Monitor-Modul
(`api/v1/monitor.route.ts`). Die öffentliche `/v1/disruptions`-Signatur bleibt unverändert.

**Filterlogik:** eine aktive Wiener-Linien-Störung ist für Station S relevant, wenn sie
eine der an S verkehrenden Linien betrifft (Auflösung der Steig-Liniennamen zu `line_id`s
wiederverwendet `listLines`, `modules/lines/lines-repository.ts`) **und** — falls sie
überhaupt `relatedStops` benennt — mindestens eine davon zu einem Steig von S gehört
(`DisruptionListFilter.relatedStopRbls` in `disruptions-read-repository.ts`, SQL über
`jsonb_array_elements_text(...)::int = any($1::int[])`, im selben `= ANY($1::int[])`-Stil,
den `stops-repository.ts`/`monitor-repository.ts` bereits für ID-Listen-Bindung etablieren).
Ohne `relatedStops` bleibt eine Meldung linienweit sichtbar; mit `relatedStops`, das keine
RBL von S nennt, wird sie ausgeschlossen — genau der gemeldete Fehlerfall.

Response: dieselbe öffentliche `Disruption`-Form wie `/v1/disruptions`
(`disruptionSchema`/`toPublicDisruption` aus `api/v1/disruptions.route.ts` exportiert und
wiederverwendet statt dupliziert) — rohe RBLs erscheinen nie in der Antwort. 404 bei
unbekannter Station, geteilter Rate-Limiter/Cache-Namespace mit den übrigen
Monitor-Routen (kurze TTL wie die reguläre Störungsliste — Störungsdaten ändern sich
seltener als Live-Abfahrten).

## Konsequenzen

- Positiv: löst den gemeldeten Fehler ohne Erweiterung des `provider_meta`-Policy-Rahmens
  und ohne die Phase-5-`stops`-Korrelation vorwegzunehmen.
- Positiv: `relatedStops`-Typo-Fix (`string[]` → `number[]`) deckt einen zweiten,
  unabhängigen Fehler auf, der bislang folgenlos blieb, weil das Feld nirgends gelesen wurde.
- Negativ: diese Aufgabe behebt nur die Backend-Voraussetzung. Der Bug bleibt auf der
  Live-Seite sichtbar, bis ein **separater Folgeauftrag in `oeffi-at/web`**
  `loadDisruptionAlerts()` von `line_ids` auf `GET /v1/monitor/stations/{id}/disruptions`
  umstellt.
- Negativ: eine dritte, RBL-basierte Vorstellung von "Ort" neben `precision`/`stops` und
  `kind_meta.station` (siehe oben) — dokumentiertes, nicht verstecktes Risiko.
- Offen: sollte künftig eine Vereinheitlichung mit der `stops`-Korrelation (ADR-0011) angegangen werden, ist dieser RBL-Filter der naheliegende erste
  Baustein, da er bereits die einzige exakte, nicht-fuzzy Verknüpfung zwischen einer
  Störungsmeldung und einer konkreten Haltestelle liefert.

## Alternativen

- **`stops.id`/WFS-`OBJECTID` als Korrelationsschlüssel**: verworfen — ADR-0011/0013 haben
  bereits live verifiziert, dass keine der geprüften Quellen einen stabilen Fremdschlüssel
  zwischen `stops` und Wiener Linien' RBL-Welt führt; eine Name-/Koordinaten-Fuzzy-Korrelation
  widerspräche dem Projektprinzip „nie erfundene Schnittstelle".
- **Neuer Query-Parameter auf `/v1/disruptions`** (z. B. `?rbl=...` oder
  `?monitor_station_id=...`): verworfen — würde `provider_meta` faktisch doch zu einem
  Bestandteil des öffentlichen, filterbaren Vertrags machen (ADR-0005) und WL-spezifische
  RBL-Semantik ins provider-agnostische Kernmodell tragen.
- **`disruption_impacts.precision` auf `'stop'` setzen, sobald `relatedStops` bekannt ist**:
  verworfen — ADR-0004 reserviert `precision='stop'` für eine Auflösung über die kanonische
  `stops`-Entität (Name, Koordinaten, PostGIS), nicht für RBL-Rohwerte. Eine Vermischung
  hätte die in ADR-0013 bereits benannten „drei parallelen Identitätssysteme" durch ein
  viertes ersetzt, ohne das eigentliche Problem (fehlende `stops`↔RBL-Verknüpfung) zu lösen.

## Nachtrag 2026-09-16 (ADR-0027)

Die oben unter "Alternativen" verworfene Idee eines neuen `/v1/disruptions`-
Query-Parameters bleibt verworfen — aber die zugrunde liegende Anforderung
("welche Station betrifft das?" für mehr als nur den Abfahrtsmonitor) kam
mit der Linienseite real zurück. ADR-0027 löst sie anders als hier verworfen:
kein neuer _Filter_-Parameter, sondern ein zusätzliches, bereits
serverseitig aufgelöstes _Response_-Feld (`location_scope`/
`affected_stations`) auf dem regulären `Disruption`-Modell — die RBL-Rohwerte
selbst verlassen den Server weiterhin nie. Diese Route
(`GET /v1/monitor/stations/{id}/disruptions`) bleibt unverändert bestehen,
für den Fall, in dem eine Station bereits bekannt ist und keine allgemeine
Auflösung nötig ist.

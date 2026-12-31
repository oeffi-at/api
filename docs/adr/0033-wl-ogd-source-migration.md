# ADR-0033: Abfahrtsmonitor-Quellenwechsel — `data.wien.gv.at` (eingefroren) → `wienerlinien.at/ogd_realtime/doku/ogd` (aktuell)

- **Status**: Accepted
- **Datum**: 2026-09-19

## Kontext

Nutzer-Meldung: Linie 27 sowie die Haltestellen-Umbenennung „Ring/Volkstheater U" →
„Parlament, U Volkstheater" (Wiener Linien, wirksam ab 22.08.2026, betrifft die Linien D,
1, 2, 46, 49, 71, 48A, N25, N38, N46, N60, N66) tauchen bei Wiener Linien auf, aber nicht
in unseren Daten (`GET /v1/lines`, Abfahrtsmonitor).

### Befund 1: „Linie 27" ist kein Bug

Live-Abfrage der aktuellen Wiener-Linien-Liniendaten zeigt: es gibt aktuell keine Linie
mit der exakten Bezeichnung „27" — nur „27A"/„27B" (Buslinien). Die (frühere)
Straßenbahnlinie 27 ist nicht in Betrieb. Da Linien ausschließlich aus Live-/Static-Feeds
übernommen werden, kann „27" nirgends auftauchen. Keine weitere Aktion.

### Befund 2: die von ADR-0013 gewählte Quelle ist seit 2020-01-10 eingefroren

ADR-0013 wählte `data.wien.gv.at/csv/wienerlinien-ogd-{haltestellen,steige,linien}.csv`
als Quelle für den Abfahrtsmonitor-Verzeichnisimport. Live-Abfrage dieser Quelle:

```
data.wien.gv.at/csv/wienerlinien-ogd-version.csv
"GUELTIG_AB";"ERSTELLT_AM"
"2020-01-10";"2020-01-10 09:51:51"
```

Diese Quelle wird seit fast sechs Jahren nicht mehr aktualisiert. Wiener Linien pflegt
seit längerem eine strukturell andere, tatsächlich tagesaktuelle Quelle unter
`https://www.wienerlinien.at/ogd_realtime/doku/ogd/`:

```
wienerlinien-ogd-version.csv
DateValidFrom;VersionDate
2026-09-19T00:50:00+02:00;2026-09-19T00:50:00+02:00
```

Genau dort ist die gemeldete Umbenennung bereits vollzogen: `DIVA 60200246` heißt dort
„Parlament, U Volkstheater"; unter der alten Quelle bleibt dieselbe physische Station
(`HALTESTELLEN_ID 1085614251`) für immer „Ring/Volkstheater U", weil diese Quelle nie
wieder aktualisiert wird. Jede Station, die seit Januar 2020 neu hinzukam, umbenannt oder
umstrukturiert wurde, fehlte uns komplett oder war strukturell falsch — nicht nur mit
altem Namen.

Zusätzlich verifiziert: die aktuelle Wiener-Linien-Echtzeitschnittstellen-Dokumentation
(`wienerlinien-echtzeitdaten-dokumentation.pdf`, V1.5, Stand 21.05.2026, unter derselben
`doku/ogd/`-URL) markiert den bisher einzig genutzten Live-Abfrageparameter `rbl`
ausdrücklich als „(veraltet)" — der aktuelle, primäre Parameter ist `stopId`.

### Warum das nicht nur ein URL-Tausch ist

Die neue Quelle ist strukturell anders geschnitten:

| Zweck                | Alt (`data.wien.gv.at`)                                                            | Neu (`wienerlinien.at/ogd_realtime/doku/ogd`)                                                                                                      |
| -------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Station (DIVA-Ebene) | `haltestellen.csv`: `HALTESTELLEN_ID;DIVA;NAME;GEMEINDE;WGS84_LAT;WGS84_LON;STAND` | `haltestellen.csv`: `DIVA;PlatformText;Municipality;MunicipalityID;Longitude;Latitude` — kein eigener HALTESTELLEN_ID mehr, DIVA ist der Schlüssel |
| Einzelner Haltepunkt | (in `steige.csv` als `STEIG_ID`)                                                   | `haltepunkte.csv`: `StopID;DIVA;StopText;Municipality;MunicipalityID;Longitude;Latitude`                                                           |
| Steig-Label          | `steige.csv` (`STEIG` je RBL)                                                      | `steige.csv`: `StopID;Platform` — nur noch das Label, **keine Linienzuordnung mehr**                                                               |
| Linie ↔ Haltepunkt   | `steige.csv`: `FK_LINIEN_ID;FK_HALTESTELLEN_ID;RICHTUNG;REIHENFOLGE;RBL_NUMMER`    | entfällt aus `steige.csv` — jetzt `fahrwegverlaeufe.csv`: `LineID;PatternID;StopSeqCount;StopID;Direction`                                         |
| Linienkatalog        | `linien.csv`: `LINIEN_ID;BEZEICHNUNG;REIHENFOLGE;ECHTZEIT;VERKEHRSMITTEL;STAND`    | `linien.csv`: `LineID;LineText;SortingHelp;Realtime;MeansOfTransport`                                                                              |
| Live-Abfrage         | `?rbl=<n>`                                                                         | `?stopId=<n>` (`rbl` weiter angenommen, aber „veraltet")                                                                                           |

Zusätzlich existiert unter derselben `doku/ogd/`-URL ein vollständiger, aktueller
GTFS-Feed (`gtfs/{agency,calendar,calendar_dates,routes,shapes,stop_times,stops,trips}.txt`,
mehrere Agenturen inkl. Wiener Lokalbahnen, Diensttage bis weit in 2026). Für den
aktuellen Bedarf (Verzeichnis + Linienkatalog) nicht nötig und mit Absicht nicht
übernommen (`stop_times.txt` allein > 60 MB, > 700.000 Zeilen — vollständige
GTFS-Übernahme wäre eine eigene, deutlich größere Aufgabe und würde
das Nicht-Ziel des ursprünglichen Rebuild-Plans „vollständige österreichweite Routenplanung"
berühren). Bleibt als mögliche künftige Referenz-/Validierungsquelle vermerkt.

## Entscheidungen

### 1. Quellenwechsel auf `wienerlinien.at/ogd_realtime/doku/ogd/`

`WL_MONITOR_STATIONS_CSV_URL`, `WL_MONITOR_PLATFORMS_CSV_URL`, `WL_MONITOR_LINES_CSV_URL`
zeigen jetzt auf die neuen URLs; zwei neue Variablen `WL_MONITOR_STOPS_CSV_URL`
(`haltepunkte.csv`) und `WL_MONITOR_ROUTES_CSV_URL` (`fahrwegverlaeufe.csv`) kommen hinzu
— fünf statt drei CSVs (`src/platform/config/env.ts`,
`providers/wiener-linien/monitor-static-client.ts`).

### 2. `rbl` und `StopID` sind derselbe Zahlenraum — kein neues Identitätsmodell nötig

Empirisch am Live-System verifiziert: `GET .../monitor?stopId=4111` (Stephansplatz)
liefert `properties.attributes.rbl: 4111` — exakt derselbe Wert. `StopID` ist keine neue,
zweite Kennung, sondern derselbe Zahlenraum, den `steige.csv`s altes `RBL_NUMMER` schon
immer verwendet hat; Wiener Linien hat nur den Parameternamen der Live-Schnittstelle
umbenannt (`rbl` → `stopId`, `rbl` bleibt aus Kompatibilität funktionsfähig, aber laut
eigener Doku veraltet).

Konsequenz: `monitor_platforms.rbl` bleibt unverändert `NOT NULL` und wird jetzt aus
`haltepunkte.csv`s `StopID` befüllt — kein nullable/opportunistisches Nachtragen, keine
neue Zuordnungstabelle für „Haltepunkt ↔ RBL". `monitor-realtime-client.ts`s
Query-Parameter wechselt von `rbl` auf `stopId` (zukunftssicher, `rbl` war nur ein Alias).

### 3. `monitor_platforms.id` wird eine DB-Identity, Routenmuster bleiben erhalten

Die Linie↔Haltepunkt-Zuordnung lebt jetzt in `fahrwegverlaeufe.csv`, das keinen
einspaltigen Natural Key mehr liefert (anders als `steige.csv`s altes `STEIG_ID`, das
schon "eine Zeile pro (Haltepunkt, Linie, Richtung)" war und direkt als `id` diente).
Migration `20260919130000_monitor_platforms_stop_identity.ts`:

- `id` wird `GENERATED BY DEFAULT AS IDENTITY`, Start bei 2.000.000.000 — weit oberhalb
  des höchsten je produktiv beobachteten `STEIG_ID`-Werts (~1,5 Mrd., siehe ADR-0013 §4),
  damit neu generierte Ids nicht mit überlebenden, nur soft-gelöschten Altzeilen
  kollidieren können. `GENERATED BY DEFAULT` (nicht `ALWAYS`), damit bestehende
  Tests/Fixtures mit explizitem `id` unverändert funktionieren.
- Neue nullable Spalte `pattern_id` (nullable nur für Altzeilen) und UNIQUE-Constraint
  `(pattern_id, rbl, wl_line_id, direction, sort_order)` — der fachliche
  Schlüssel für den Upsert. `upsertMonitorPlatform()` gibt die zugewiesene `id` jetzt
  zurück (`Promise<number>` statt `Promise<void>`), damit
  `run-monitor-static-import.ts` weiterhin per Id-Mengendifferenz erkennt, was seit dem
  letzten Lauf weggefallen ist (unverändert dieselbe Retirement-/Deletion-Guard-Logik wie
  vorher, nur mit einer anders herkommenden Id-Menge).

Mehrere Routenmuster (`PatternID`) je (Haltepunkt, Linie, Richtung) — Verzweigungen/
Kurzführungen und wiederholte Besuche — bleiben beim Import getrennt. Der Route-Builder
gruppiert neue Zeilen nach `(wl_line_id, pattern_id)` und kann dadurch jede vollständige
Sequenz unabhängig ordnen, statt gleiche `StopSeqCount`-Werte verschiedener Muster als
Widerspruch zu behandeln oder spätere Besuche zu verwerfen. Altzeilen ohne `pattern_id`
verwenden weiterhin `wl_line_id` als Fallback-Variantenschlüssel.

### 4. `monitor_stations` bleibt strukturell gleich, jetzt DIVA-zentriert befüllt

`monitor_stations.id` wird jetzt direkt aus `haltestellen.csv`s `DIVA` befüllt (vorher aus
`HALTESTELLEN_ID`, einer feineren, weniger korrekten Untergliederung derselben Information
— siehe ADR-0013 §2). Keine Schemaänderung nötig, `diva`-Spalte bleibt (jetzt identisch zu
`id`, redundant aber harmlos).

### 5. Reale Datenqualität in `fahrwegverlaeufe.csv`: fehlendes `Direction`-Feld

Live-Fund beim ersten echten Importlauf: manche Zeilen enden ganz ohne das letzte
`Direction`-Feld (nicht nur leer), z. B. `301;1;1;4134`. `csv-parse` bricht darüber
standardmäßig für die gesamte Datei ab. `parseCsv()` nutzt jetzt
`relax_column_count: true`; ein fehlendes Feld wird zu einem ehrlichen Leerstring, nie zu
einer erfundenen Richtung.

## Konsequenzen

- **Live verifiziert, nicht nur gegen Fixtures**: echter Lauf von
  `job:import:wiener-linien-monitor-static` gegen die neuen URLs importiert 2007
  Stationen / 13.657 Zeilen; `DIVA 60200246` heißt danach korrekt „Parlament, U
  Volkstheater", alle vom Melder genannten Linien (D, 1, 2, 46, 49, 71, 48A, N25, N38,
  N46, N60, N66) sind an dieser Station vorhanden.
- **Kontraktänderung offengelegt, nicht versteckt**: `direction`-Werte auf
  `GET /v1/monitor/lines/{line}/route` und in `monitor_platforms.direction` ändern sich
  von `"H"`/`"R"` auf `"1"`/`"2"` (teils leer) — die bestehende Gruppierungslogik
  (`line-route-builder.ts`) gruppiert bereits nach "was tatsächlich vorkommt", nicht
  hartkodiert, und ist davon nicht betroffen. Ein Frontend-Konsument, der exakt auf
  `"H"`/`"R"` prüft, müsste angepasst werden — eigener, separat zu beauftragender
  Folgeauftrag im Repository `oeffi-at/web` (siehe
  Trennung Backend/Frontend, [PROJECT_GUIDE.md](../PROJECT_GUIDE.md) §5).
- **Kein Breaking Change am JSON-Vertrag selbst**: `openapi/openapi.json` unverändert
  (`pnpm openapi:check` grün) — nur Feldwerte ändern sich, keine Feldnamen/-typen.
- Offen (bewusst nicht Teil dieser Aufgabe): ob die separate WFS-Kartenquelle
  (`data.wien.gv.at` `OEFFLINIENOGD`/`OEFFHALTESTOGD`, Phase 5 Modul 3, ADR-0011) ebenfalls
  veraltet ist, wurde hier nicht geprüft.
- Offen: volle GTFS-Übernahme bliebe ein eigener, deutlich größerer Folgeauftrag
  (Routenplanung ist explizites Nicht-Ziel der ersten Version).

## Alternativen

- **Nur den Stationsnamen aktualisieren, RBL/Linien-Zuordnung aus der alten Quelle
  belassen**: verworfen — die alte Quelle wird nie wieder aktualisiert; das hätte das
  eigentliche Problem (jede seit 2020 neue/umstrukturierte Station fehlt) nicht gelöst,
  nur den einen gemeldeten Fall notdürftig kaschiert.
- **RBL als nullable, opportunistisch aus Live-Antworten nachgetragenes Feld**: verworfen,
  nachdem empirisch verifiziert wurde, dass `StopID` exakt derselbe Wert wie das alte RBL
  ist — ein Bootstrapping-Problem, das es in Wirklichkeit nicht gibt.
- **Volle GTFS-Übernahme statt der fünf Zusatz-CSVs**: verworfen für diesen Auftrag —
  deutlich größerer Umfang (Fahrpläne, Shapes, mehrere Agenturen) für einen Bedarf, der nur
  Verzeichnis + Linienkatalog braucht; bleibt als Referenzquelle vermerkt.

## Nachtrag (2026-09-27)

- Der Parser verwendet `relax_column_count_less` (nur fehlende Spalten erlaubt), nicht `relax_column_count`.
- Richtungslose Patterns und die Primary-Wahl: siehe [ADR-0038](./0038-line-route-variants.md). Dort ist GTFS als Quelle für Fahrtenhäufigkeiten als Future Work vermerkt.

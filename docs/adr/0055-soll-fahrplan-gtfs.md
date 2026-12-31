# ADR-0055: Soll-Fahrplan aus GTFS (Wiener Linien, ÖBB)

- Status: Accepted
- Datum: 2026-12-13

## Kontext

Ziel (2026-12-13): die GTFS-Fahrpläne der Wiener Linien und der ÖBB einbinden. Bis dahin kannte öffi.at nur die Echtzeit der Wiener Linien (`/v1/stations/{id}/departures`, Proxy). Es fehlten:

- Züge der ÖBB (S-Bahn, Regional- und Fernverkehr) an Wiener Haltestellen. Die WL-Echtzeit kennt sie nicht.
- Abfahrten, wenn die WL-Echtzeit ausfällt (der Endpunkt antwortet dann 404), und Abfahrten für einen späteren Zeitpunkt.

Quellen, geprüft am 2026-12-13 (siehe auch OPEN_DATA_SOURCES.md):

| Feed          | URL                                                                                                                       | Lizenz                                  | Größe                                 | Inhalt                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------- |
| Wiener Linien | `https://www.wienerlinien.at/ogd_realtime/doku/ogd/gtfs/gtfs.zip`                                                         | CC BY 4.0, Stadt Wien – data.wien.gv.at | 99 MB ZIP, 904 MB entpackt            | Wiener Linien und Wiener Lokalbahnen; 468.334 Fahrten, 8,9 Mio. `stop_times` |
| ÖBB           | `https://static.web.oebb.at/open-data/soll-fahrplan-gtfs/GTFS_Fahrplan_<Jahr>.zip` (hinter der Checkbox auf data.oebb.at) | CC BY 4.0, ÖBB-Personenverkehr AG       | 174 MB ZIP, davon 666 MB `shapes.txt` | ganz Österreich; 15.165 Fahrten, 174.125 `stop_times`                        |

Der ÖBB-Eintrag auf data.gv.at (`919d40b2-…`) ist der Fahrplan 2019/20 und wird nicht genutzt. Der Datensatz zur VO (EU) 2024/490 ist kein Fahrplan (Stationsausstattung als NeTEx, wöchentliche Zuglaufdaten) und nicht Teil dieser Entscheidung; die Zuglaufdaten sind für eine spätere Statistik interessant.

Beide Feeds galten nur bis 2026-12-12. Am Tag des Fahrplanwechsels (2026-12-13) gab es weder einen neuen WL-Feed noch `GTFS_Fahrplan_2027.zip`.

## Entscheidung

1. **Eigenes Modul `modules/timetable`, generischer Leser `providers/gtfs`.** Was sich zwischen den Feeds unterscheidet (Liniennamen, Verkehrsmittel, Zugnummer, „über“-Halte, Steig-Zuordnung), steht in Feed-Profilen (`domain/feed-profiles.ts`). Getrennt vom Echtzeit-Modul `monitor`, wie `monitor` von `stops` getrennt ist (ADR-0013).

2. **Getaktete Fahrtmuster statt `stop_times`.** Fahrten mit denselben Halten und denselben Zeitabständen teilen ein Muster (`timetable_pattern_stops`); je Fahrt bleiben Muster, Startzeit, Dienst, Linie, Ziel und Zugnummer (`timetable_trips`). WL: 12.759 Muster mit 267.437 Halten statt 8,9 Mio. Zeilen. `shapes.txt`, `pathways.txt` und `levels.txt` werden nicht übernommen. Lokal gemessen: WL-Import 92 s (Lesen 52 s), ÖBB-Lesen 2 s, zusammen rund 140 MB in der Datenbank, Spitzen-RSS des Imports 434 MB mit `--max-old-space-size=384`.

3. **Feed-Versionen, atomar umgeschaltet.** Jeder Import schreibt eine vollständige Version (`timetable_feed_versions`, Kindtabellen mit `ON DELETE CASCADE`). Schreiben, Verknüpfen, Aktivieren und Löschen der alten Version laufen in einer Transaktion. Die API liest nur die aktive Version je Feed.

4. **Bedingter Download, gestreamt.** `safeDownloadToFile` (`platform/http/safe-http-client.ts`) schreibt direkt in eine Temp-Datei, mit denselben Schutzregeln wie `safeFetch` (Host-Allowlist je Redirect, Timeouts, Byte-Deckel, Retries, ADR-0019) und `If-None-Match`/`If-Modified-Since`. Ein unveränderter Feed (304) wird nicht gelesen. Die ZIP-Dateien werden mit `yauzl` (MIT) zeilenweise entpackt und geparst.

5. **Welche Version gilt.** `domain/activation.ts`: Eine neue Version ersetzt die aktive nur, wenn sie nicht leer ist und, solange die aktive heute gilt, heute ebenfalls gilt und mindestens `TIMETABLE_MIN_TRIP_RATIO` (0,8) der Fahrten hat. Ein früh veröffentlichter Fahrplan für das nächste Jahr wird erst am Wechseltag übernommen. Für die ÖBB probiert der Job das kommende (in den letzten 45 Tagen vor dem Wechsel), das laufende und das vorige Fahrplanjahr; ein 404 führt zum nächsten Kandidaten. Das Fahrplanjahr beginnt am zweiten Sonntag im Dezember.

6. **Ablauf ist sichtbar.** `source_status` (`timetable_wiener_linien`, `timetable_oebb`) steht auf `stale`, wenn der Fahrplan in weniger als `TIMETABLE_EXPIRY_WARNING_DAYS` (14) Tagen endet oder abgelaufen ist; die Betriebs-Benachrichtigung (ADR-0022) meldet das. Die API liefert dann leere Listen mit `coverage[].covers_requested_day = false`, nie Abfahrten über das Ende hinaus.

7. **Haltestellen über die DHID.** Beide Feeds nutzen österreichische DHIDs (`at:49:1184:0:10`). Im VOR-Gebiet (Regionen 41, 43, 49) ist die dritte Stelle die Nummer der WL-DIVA: `at:49:1184` ↔ `60201184`. Weiter als 1.500 m von der Station entfernt gilt das als Kollision. WL-Steige bekommen zusätzlich den nächsten Abfahrtsmonitor-Steig derselben Linie im Umkreis von 40 m. Ergebnis 2026-12-13: WL 4.325 von 4.348 Steigen verknüpft (17 ohne Station, 6 zu weit), alle 50 ÖBB-Stationen in Wien. Die Verknüpfung wird bei jedem Lauf neu berechnet, auch wenn der Feed unverändert ist, weil das Haltestellenverzeichnis davor importiert wird. Neue Stationen legt der Fahrplan nicht an: Das WL-Verzeichnis enthält auch reine ÖBB-Stationen wie Penzing.

8. **ÖBB-Umfang.** Gespeichert werden nur ÖBB-Fahrten, die in Wien (Region 49) oder an einer anderen Abfahrtsmonitor-Station (Badner Bahn) halten, mit ihrem ganzen Laufweg für Ziel und „über“ (2026er Feed: 6.740 von 15.165 Fahrten). Das sind Wien und die Stationen der Badner Bahn, nicht ganz Österreich.

9. **Additiver API-Vertrag** `GET /v1/stations/{id}/timetable`: zeitlich sortierte Liste mit `time_planned` (Wiener Zeit mit Offset), `line`, `mode`, `operator`, `towards`, `platform` (WL: Steig des Abfahrtsmonitors, ÖBB: Gleis), `platform_id`, `train_number` (ÖBB), `via` (ÖBB, bis zu vier nächste Halte ohne Ziel; für den Bahnhof-Stil der Abfahrtsmonitor-Embeds) und `coverage` je Feed. Parameter `from`, `duration_minutes` (Standard 240), `limit` (Standard 20), `operator`. Ankünfte an der Endstelle und Halte ohne Einstieg fehlen. Cache 60 s. `/departures` bleibt unverändert.

10. **Zeiten nach GTFS-Regel.** Zeiten über 24:00 gehören zum Vortag; Bezugspunkt ist „Mittag minus 12 Stunden“ in Europe/Vienna, damit 08:00 auch an den Umstellungstagen 08:00 bleibt (`providers/gtfs/gtfs-time.ts`).

11. **Linienanzeige.** WL: Liniennamen wie im Abfahrtsmonitor, `BB` wird `WLB` (ADR-0048), das „Wien “ vor Zielen fällt weg. ÖBB: S-Bahn- und Regionallinien mit Nummer (`S60`, `REX62`, `CJX9`), Fernverkehr mit Zuggattung (`RJX`, `NJ`); Zugnummer aus `trip_short_name`.

## Folgen

- Neuer Teiljob `timetable` im täglichen Cronjob nach dem Haltestellenverzeichnis (`run-daily-imports`), einzeln `pnpm job:import:timetable`.
- Migration `20261213120000_timetable`, rein additiv.
- Neue Abhängigkeit `yauzl`.
- Namensnennung beider Quellen im Frontend (Lizenzseite und dort, wo Fahrplandaten erscheinen).

## Nicht umgesetzt

- **Hauptvariante im Linienverlauf nach Fahrtenzahl** (ADR-0038, Future Work): Die GTFS-Muster müssten auf die Muster des Haltestellenverzeichnisses abgebildet werden, und eine falsche Zuordnung würde die Linienseiten aller Linien verändern. Bleibt ein eigener Auftrag; die Daten dafür liegen jetzt vor.
- **Zuordnung ÖBB-Linien ↔ `lines`:** ÖBB-Störungen tragen keine Linien, es gibt nichts abzugleichen.
- Routenplanung, Echtzeit für ÖBB (keine offene Quelle), Stationsausstattung und Zuglaufdaten (VO 2024/490).

## Alternativen

- **Alle `stop_times` speichern:** 8,9 Mio. Zeilen für WL allein, ohne Nutzen gegenüber den Mustern.
- **Nur ein Zeitfenster (z. B. 7 Tage) vorberechnen:** etwa 630.000 Halte je WL-Werktag, also mehr Zeilen als das Mustermodell und täglicher Neuaufbau.
- **Eisenbahn-GTFS der Mobilitätsverbünde statt ÖBB-Datei:** braucht ein Konto und die Annahme der Lizenz je Datensatz; die ÖBB-Datei ist direkt abrufbar.

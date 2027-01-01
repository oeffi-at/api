# ADR-0057: Daten der Mobilitätsverbünde Österreich für ganz Österreich

- Status: Proposed
- Datum: 2026-12-20

## Kontext

Die Mobilitätsverbünde Österreich OG (MVO) veröffentlichen auf `data.mobilitaetsverbuende.at` die Soll-Fahrpläne aller Verkehrsverbünde (GTFS, NeTEx, DINO), einen Eisenbahn-Fahrplan und ein österreichweites Haltestellenverzeichnis ([OPEN_DATA_SOURCES §3](../OPEN_DATA_SOURCES.md)). Echtzeit und Störungsmeldungen gibt es dort nicht; die MVO planen sie schrittweise bis 2028.

Die Daten stehen unter der „Datenlizenz Mobilitätsverbünde Österreich“ (Lizenzvereinbarung DBP v1.1). Sie ist CC BY 4.0 nachgebaut, weicht aber ab:

- **6(a):** Die Lizenz gilt nur während der Gültigkeit des Datensatzes; danach nur noch Statistik und Forschung.
- **7(d):** Vertragsstrafe bei groben Verstößen und im Falle kommerzieller Nutzung.
- **5(c):** Schad- und Klagloshaltung der MVO bei Ansprüchen Dritter.
- **3(a), 3(a)(4), 2(a)(6):** Namensnennung mit Lizenz- und Haftungshinweis und Änderungsvermerk; Pflichten an Empfänger weitergeben.
- **9(c):** Änderungen der Lizenz und Zustimmungen gelten nur schriftlich.

öffi.at ist kostenlos und ohne Werbung. Die Daten sollen für ganz Österreich genutzt werden; die Lizenzregeln unten setzen die Bedingungen um.

Katalog am 2026-12-20 (öffentlich, ohne Anmeldung): Alle Fahrplan-Datensätze haben eine Version für das Fahrplanjahr 2027 und werden täglich neu erzeugt. Verbund-GTFS und Eisenbahn-GTFS zusammen rund 600 MB gepackt. Download nur mit Konto und angenommener Lizenz je Datensatz, über ein Token von `user.mobilitaetsverbuende.at`.

## Entscheidung

1. **MVO-Daten werden für ganz Österreich genutzt:** Soll-Fahrpläne der Verbünde (GTFS 52–58, 69), Eisenbahn-GTFS (66) als Ausweichquelle für den ÖBB-Feed, Haltestellenverzeichnis (46). Außerhalb Wiens zeigt öffi.at Haltestellen, Linien, Abfahrten laut Fahrplan und die ÖBB-Störungen des jeweiligen Bundeslands; Echtzeit und Störungen anderer Unternehmen fehlen dort, und die Seiten sagen das.
2. **Gebiet als neue Dimension** (`regions`, `operator_regions`, Haltestellen über die DHID-Region). Gespeichert wird je Bundesland; ob die Seite später nach Städten gliedert, ist offen. `operator_regions` ist noch nicht angelegt.
3. **Fahrplanmodul nach ADR-0055** trägt die Verbünde: ein Feed-Profil je Verbund plus `mvo-rail`. Feste Rangfolge gegen Doppelte: Bahn nur aus dem ÖBB-Feed (Ausweich `mvo-rail`), Wiener Linien nur aus dem WL-Feed, alles andere aus dem Verbund-Feed.
4. **Eigener Download-Client** `src/providers/mvo/` mit festen Hosts (`data.mobilitaetsverbuende.at`, `user.mobilitaetsverbuende.at`), Schutzregeln nach ADR-0019, Zugangsdaten nur aus der Env, nie im Log.
5. **API additiv** (ADR-0054): `region` mit Standard `wien`, `GET /v1/regions`, `source` je Abfahrt und je `coverage`. Ohne Parameter liefert jede Antwort dieselben Einträge mit unveränderten Werten; neu sind nur zusätzliche Felder. `wien` umfasst den heutigen Umfang einschließlich der Badner-Bahn-Stationen in Niederösterreich (Haltestellen können mehreren Gebieten angehören).

### Haltestellenverzeichnis

Umgesetzt für das Haltestellenverzeichnis (Datensatz 46, `haltestellen.csv`):

- **Eine Tabelle, zwei Quellen:** `monitor_stations` bekommt `source` (`wiener_linien` oder `mvo`) und `dhid`. Die ID bleibt die DIVA (`hst_diva`), auch außerhalb des VOR-Gebiets; die Regel `60200000 + Nummer` gilt nur dort. Wiener Adressen und IDs ändern sich nicht.
- **Gebiete:** `regions` führt die neun Bundesländer mit ihrem DHID-Vorsatz (`at:41` bis `at:49`, Wien `wien`), `station_regions` ordnet Haltestellen zu (n:m). Der Wiener-Linien-Import ordnet seine Haltestellen `wien` zu, auch die Badner-Bahn-Stationen in Niederösterreich. Der MVO-Import ergänzt das Bundesland aus der DHID und vergibt `wien` nie. Reine MVO-Haltestellen in Wien (nur Regionalbusse) haben deshalb vorerst kein Gebiet und erscheinen nirgends.
- **Wiener Linien gewinnt:** Gibt es eine DIVA schon aus dem Wiener-Linien-Datensatz, bleiben Name, Lage und Sichtbarkeit; der MVO-Import ergänzt nur `dhid` und das Bundesland. Jeder Import mustert nur Zeilen seiner eigenen Quelle aus.
- **Lesestellen begrenzt:** Jede Abfrage auf `monitor_stations` filtert über `stationInRegion()` auf `wien`, bis die API ein Gebiet annimmt. Bewusste Ausnahmen stehen im Code mit `region-guard: Grund`; ein Test findet neue Abfragen ohne Filter.
- **Fahrplan-Halte:** Ein Fahrplan-Halt gehört zur Haltestelle mit derselben Stations-DHID (erste drei Teile der Steig-ID, auch bei vierteiligen IDs; verknüpft werden nur Einstiegs-Halte mit `location_type` 0, Elternhalte `Pat:` nicht). Verknüpft wird nur mit Haltestellen des Gebiets, das der Aufrufer `loadLinkTargets` übergibt (heute `wien`); die DIVA-Regel bleibt der Rückfall für Haltestellen ohne DHID. Steige außerhalb Wiens kommen nicht in `monitor_platforms` (das sind Echtzeit-Steige); der Bahnsteig kommt aus `timetable_stops.platform_code`.
- **Import:** täglich nach dem Wiener-Linien-Verzeichnis, nur mit `MVO_STATIONS_ENABLED=true` und Zugangsdaten, Quelle `stations_mvo`. Eine neue Datei erkennt er an `dataSetVersion.id`. Die Lizenz (L5) prüft er bei jedem Lauf. Ist die gespeicherte Version älter als `MVO_MAX_VERSION_AGE_DAYS`, blendet er alle MVO-Haltestellen aus und nimmt das von MVO Ergänzte von den Wiener-Linien-Zeilen (L1), auch bei abgeschaltetem Import. Eine Datei mit weniger als 25.000 brauchbaren Haltestellen oder zu vielen fehlenden verwirft er ganz; der Vergleich läuft auch gegen die Zahl der zuletzt importierten Datei (`mvo_data_set_versions.station_count`).

### Lizenzregeln

| #   | Lizenz           | Regel im Code und Betrieb                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L1  | 6(a), 7(d)       | MVO-Fahrpläne verschwinden hart aus API und Anzeige, sobald sie nicht mehr gelten: am früheren von `feed_end_date` und Kalenderende, oder wenn die gespeicherte Version älter als `MVO_MAX_VERSION_AGE_DAYS` ist. Der Import schreibt daraus je Version ein festes `expires_at` in die Datenbank; die API liest nur Versionen mit `expires_at` in der Zukunft. So greift der Ablauf auch, wenn der Cronjob ausfällt, und die API braucht keine eigene Einstellung. `activeVersions` im Katalog taugt nicht als Ablauf (VOR führt dort 2021–2027 als aktiv, ohne Enddatum); einen Nachfolger erkennt der Import an einer neuen `dataSetVersion.id` (Messung 2026-12-20). Kein Weiterzeigen bis zum Nachfolger; der Deletion Guard behält nie eine abgelaufene MVO-Version. Abgelaufene Versionen werden gelöscht. |
| L2  | 3(a)             | „Datenquelle: Mobilitätsverbünde Österreich OG – data.mobilitaetsverbuende.at“ mit Lizenz- und Haftungshinweis und Vermerk „bearbeitet“ überall, wo MVO-Daten erscheinen, und auf der Lizenzseite.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| L3  | 3(a)(4), 2(a)(6) | Hinweis auf die Lizenz und ihre Pflichten in OpenAPI, API-Doku und bei Einbettungen.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| L4  | 7(d)             | Solange MVO-Daten im Einsatz sind: keine Werbung, keine bezahlten Funktionen, keine Spenden mit Gegenleistung, ohne die Lizenz vorher neu zu prüfen.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| L5  | 9(c)             | Vor dem ersten Download wird der beim Datensatz angezeigte Lizenztext mit v1.1 verglichen. Weicht er bei 5–7 ab, wird diese ADR neu bewertet.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

## Folgen

- Außerhalb Wiens ist öffi.at eine Fahrplan-Auskunft mit Bahn-Störungen, kein Störungsdienst. Texte und Hilfe müssen das sagen (Hilfeartikel `/hilfe/andere-staedte` in oeffi#180).
- Datenmenge etwa sechsmal Wien.
- Ein Ausfall des Imports länger als die Gültigkeit führt zu einer Lücke statt zu alten Daten (gewollt, L1); `source_status` und Betriebsbenachrichtigung (ADR-0022) melden es.

## Verworfen

- **Nur Wien mit MVO-Daten verbessern:** erste Fassung des Plans; zugunsten ganz Österreichs verworfen.
- **VAO „Start“:** 100 Abfragen am Tag, keine Rechte an den Daten.

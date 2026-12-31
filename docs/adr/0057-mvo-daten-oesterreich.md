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
2. **Gebiet als neue Dimension** (`regions`, `operator_regions`, Haltestellen über die DHID-Region). Ob ein Gebiet ein Bundesland oder eine Stadt ist, ist offen.
3. **Fahrplanmodul nach ADR-0055** trägt die Verbünde: ein Feed-Profil je Verbund plus `mvo-rail`. Feste Rangfolge gegen Doppelte: Bahn nur aus dem ÖBB-Feed (Ausweich `mvo-rail`), Wiener Linien nur aus dem WL-Feed, alles andere aus dem Verbund-Feed.
4. **Eigener Download-Client** `src/providers/mvo/` mit festen Hosts (`data.mobilitaetsverbuende.at`, `user.mobilitaetsverbuende.at`), Schutzregeln nach ADR-0019, Zugangsdaten nur aus der Env, nie im Log.
5. **API additiv** (ADR-0054): `region` mit Standard `wien`, `GET /v1/regions`, `source` je Abfahrt und je `coverage`. Ohne Parameter liefert jede Antwort dieselben Einträge mit unveränderten Werten; neu sind nur zusätzliche Felder. `wien` umfasst den heutigen Umfang einschließlich der Badner-Bahn-Stationen in Niederösterreich (Haltestellen können mehreren Gebieten angehören).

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

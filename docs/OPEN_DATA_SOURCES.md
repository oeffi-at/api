# OPEN_DATA_SOURCES.md — Bestandsaufnahme offener Mobilitätsdaten (ÖBB, Mobilitätsverbünde Österreich)

Analysedokument, Stand 2026-10-22. Es bewertet zwei Datenportale als mögliche künftige Quellen für öffi.at und trifft **keine** Architekturentscheidungen — die gehören in eine ADR, sobald ein Folgeauftrag eine Quelle tatsächlich anbindet. Als „geprüft“ gilt nur, was am Stichtag direkt am Portal, an der Katalog-API oder an einer heruntergeladenen Datei nachgesehen wurde; alles andere steht unter [§5 Offene Fragen](#5-offene-fragen).

## 1. Ausgangslage

Heute angebunden ([ARCHITECTURE.md](./ARCHITECTURE.md), [ADR-0033](./adr/0033-wl-ogd-source-migration.md), [ADR-0009](./adr/0009-oebb-category-and-state-mapping.md)):

- **Wiener Linien OGD** — statisches Netz, Störungen, News, Echtzeit-Abfahrtsmonitor.
- **ÖBB** — nur Störungsmeldungen aus dem öffentlichen `unsereoebb.at`-RSS-Feed (`src/providers/oebb/`), keine Linien-, Haltestellen- oder Fahrplandaten.
- **GeoSphere** — Wetter.

Die [ROADMAP](../ROADMAP.md) führt unter „Later / Ideas“ weitere Verkehrsunternehmen (VOR, Graz) und Routenplanung. Beides setzt Daten außerhalb Wiens voraus, die keine der heutigen Quellen liefert.

## 2. ÖBB Open Data — [data.oebb.at](https://data.oebb.at/de/datensaetze)

Portalbedingungen ([Nutzungsbedingungen](https://data.oebb.at/de/nutzungsbedingungen)): Lizenz wird **je Datensatz** festgelegt, „im Regelfall“ CC BY 3.0 oder 4.0; kommerzielle und nichtkommerzielle Weiterverwendung erlaubt; ÖBB-Marken brauchen weiterhin die Zustimmung des Rechteinhabers; Portal darf nicht übermäßig belastet werden.

### 2.1 Geprüfte, für öffi.at relevante Datensätze

| Datensatz                                                                                                                                  | Inhalt                                                                                                                                                                                                                          | Lizenz                                                          | Aktualisierung                     | Zugang                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------- |
| [Soll-Fahrplan GTFS](https://data.oebb.at/de/datensaetze~soll-fahrplan-gtfs~)                                                              | GTFS-Soll-Fahrplan der ÖBB-Personenverkehr AG sowie City Air Terminal und Montafonerbahn, Fahrplanperiode 14.12.2025–12.12.2026. Postbus wird nicht genannt.                                                                    | CC BY 4.0                                                       | jährlich                           | Download erst nach Bestätigung der Nutzungsbedingungen (Checkbox) |
| [Fahrzeuge Personenverkehr](https://data.oebb.at/de/datensaetze~fahrzeuge-personenverkehr~)                                                | XLSX, eine Zeile je Baureihe/Wagentyp. Spaltengruppe „Komfort (PV)“ mit **„Klimatisierter Fahrgastinnenraum“**, PRM-Fähigkeit, W-LAN, WC-Anzahl, 1. Klasse.                                                                     | CC BY 4.0                                                       | „bei Bedarf“ (geändert 27.10.2025) | Direktlink                                                        |
| [Datenbereitstellung VO (EU) 2024/490 (MMTIS)](https://data.oebb.at/de/datensaetze~datenbereitstellung_delegierte_verordnung_eu_2024-490~) | NeTEx zu Anlagen der ÖBB-Infrastruktur AG (`NETEX_2026.zip`, gültig 01.12.2025–01.12.2026; laut Schlagworten Stationsattribute wie Aufzüge, Rolltreppen, Umsteigezeiten) und „Zugfahrten“-CSV inkl. Ausfällen und Verspätungen. | CC BY 3.0 AT, Namensnennung „Datenquelle: ÖBB-Infrastruktur AG“ | „mindestens wöchentlich“           | Download erst nach Bestätigung der Nutzungsbedingungen            |
| [Verzeichnis der Verkehrsstationen](https://data.oebb.at/de/datensaetze~verzeichnis-der-verkehrsstationen~)                                | XLSX, Stationsverzeichnis aus den Schienennetz-Nutzungsbedingungen, Fahrplanperiode 2026.                                                                                                                                       | CC BY 3.0 AT                                                    | nicht angegeben                    | Direktlink                                                        |

Stichprobe „Klimatisierter Fahrgastinnenraum“ (Datei `Fahrzeugdaten_PV_Fahrzeuge_2025.xlsx`): „ja“ u. a. bei Talent (4023/4024/4124), Cityjet (4744/4746/4748), Desiro (5022), Doppelstockwagen, railjet, Nightjet; „nein“ bei 4020, 5047 und den CRD-Wagen. Lokomotiven haben keinen Wert.

### 2.2 Weitere Datensätze (nicht im Detail geprüft)

Shared-Mobility-Standorte, Geo Netz, Streckendaten Notfallmanagement, Streckennetz Nachtzüge, Preise/Relationen/Tarifbestimmungen (PDF), Triebfahrzeuge (PDF-Datenblätter), Umweltdaten (Holding, Infrastruktur), Verschubstandorte, Fahrplanbilder (PDF), Nachhaltigkeitskennzahlen RCG. Für öffi.at derzeit ohne erkennbaren Nutzen; Lizenzen nicht einzeln geprüft.

## 3. Mobilitätsverbünde Österreich — [data.mobilitaetsverbuende.at](https://data.mobilitaetsverbuende.at/de/data-sets)

Der Katalog ist über die öffentliche API `GET https://data.mobilitaetsverbuende.at/api/public/v1/data-sets?tagFilterModeInclusive=true` abrufbar (ohne Anmeldung, geprüft). Am Stichtag: **51 Datensätze**, alle unter der „Datenlizenz Mobilitätsverbünde Österreich“.

| Gruppe                     | Datensätze (Katalog-ID)                                                                                                                               |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fahrplan je Verbund, GTFS  | VOR (52), Steiermark (53, zusätzlich 72 „in neun Teilen ohne ÖBB“), Salzburg (54), Kärnten (55), OÖVV (56), Tirol (57), Vorarlberg (58), Linz AG (69) |
| Fahrplan je Verbund, NeTEx | VOR (59), Steiermark (60), Salzburg (61), Kärnten (62), OÖVV (63), Tirol (64), Vorarlberg (65), Linz AG (68)                                          |
| Fahrplan je Verbund, DINO  | 81–88, zusätzlich „+ DRT“-Varianten 89–95                                                                                                             |
| Bedarfsverkehr „Flex“ GTFS | 73–80                                                                                                                                                 |
| Eisenbahn                  | GTFS aktuell (66), NeTEx aktuell (67), GTFS/NeTEx Stichtag Fahrplanwechsel (70/71)                                                                    |
| Österreichweit             | Haltestellen CSV/JSON/SHAPE (46/47/48), Liniennetz CSV/JSON/SHAPE (49/50/51), OJP-Übergabepunkte (21)                                                 |

Die Fahrplandatensätze decken laut Beschreibung das gesamte Fahrplanjahr ab und werden laufend aktualisiert (Beispiel: Datensatz 95 hatte eine Version vom 21.10.2026).

[Nutzungsbedingungen](https://mobilitaetsverbuende.atlassian.net/wiki/spaces/DBP/pages/85524481/Nutzungsbedingungen):

- Vervielfältigen, verbreiten, öffentlich zugänglich machen, kommerziell nutzen und Abwandlungen sind erlaubt.
- Pflicht-Namensnennung „an geeigneter Stelle“: **„Datenquelle: Mobilitätsverbünde Österreich OG – data.mobilitaetsverbuende.at“**.
- Anwendungen sollen den Mobilitätsverbünden gemeldet werden.
- Keine Gewährleistung; Wartungsfenster möglich.
- Laut [FAQ](https://mobilitaetsverbuende.atlassian.net/wiki/spaces/DBP/pages/85426194/FAQs+-+Frequently+Asked+Questions) wird der Download „erst nach der Zustimmung der Lizenz“ freigeschaltet.
- **Download per API** ([Public API Download for DBP](https://mobilitaetsverbuende.atlassian.net/wiki/spaces/DBP/pages/231145473/Public+API+Download+for+DBP)): Konto, Lizenz je Datensatz einmal im Web annehmen, Token von `user.mobilitaetsverbuende.at` (Keycloak, Benutzername und Passwort, Client `dbp-public-ui`), Datei unter `/api/public/v1/data-sets/{id}/{jahr}/file`.
- **Lizenzvereinbarung DBP v1.1** ([Muster-PDF](https://mobilitaetsdaten.gv.at/sites/default/files/metadataset/contract_examples/Lizenzvereinbarung_DBP_v1.1.pdf)): Abweichungen von CC BY 4.0 und die Regeln, die öffi.at daraus ableitet, stehen in [ADR-0057](./adr/0057-mvo-daten-oesterreich.md). Ob der beim Datensatz angezeigte Text dem Muster entspricht, ist noch zu prüfen.
- **Stand 2026-12-20:** alle Fahrplan-Datensätze mit Version für 2027, täglich neu erzeugt. GTFS-Größen gepackt: VOR 136 MB, Steiermark 70 MB, Tirol 75 MB, OÖVV 53 MB, Salzburg 26 MB, Kärnten 23 MB, Vorarlberg 18 MB, Linz AG 5 MB, Eisenbahn 183 MB; Haltestellen CSV 13 MB.

## 4. Was beide Portale nicht liefern

- **Keine Echtzeit** — weder GTFS-RT noch SIRI. Die ÖBB-„Zugfahrten“-CSV wird „mindestens wöchentlich“ aktualisiert und taugt damit nur für Rückblick und Statistik.
- **Keine Störungsmeldungen.** Der heutige ÖBB-RSS-Feed bleibt die einzige ÖBB-Störungsquelle; für VOR und Graz ändert sich der Befund aus der ROADMAP nicht.
- **Keine Zuordnung Fahrt → Fahrzeug-Baureihe** in den geprüften Beschreibungen. Die ÖBB-Klimaangabe existiert nur je Baureihe, nicht je Fahrt.

## 5. Offene Fragen

- Rate-Limits der MVO-Download-API sind nicht dokumentiert.
- Ob der Lizenztext beim Datensatz dem Muster DBP v1.1 entspricht (ADR-0057, L5).
- Tatsächlicher Inhalt der ÖBB-NeTEx- und „Zugfahrten“-Dateien sowie aller GTFS-Archive — nicht heruntergeladen, nur Beschreibungen gelesen.
- Ob irgendein Datensatz (z. B. NeTEx-Fahrzeugumläufe) die Baureihe je Fahrt enthält.
- Postbus-Abdeckung: weder im ÖBB-GTFS genannt noch geprüft, ob die Verbund-GTFS sie enthalten.
- Datenmenge und Importdauer der Fahrplandaten im Verhältnis zum verfügbaren Speicher.

## 5a. Stand Soll-Fahrplan (2026-12-13, ADR-0055)

Umgesetzt für Wien: GTFS der Wiener Linien (`wienerlinien.at/ogd_realtime/doku/ogd/gtfs/gtfs.zip`) und der ÖBB (`static.web.oebb.at/open-data/soll-fahrplan-gtfs/GTFS_Fahrplan_<Jahr>.zip`, Direktlink ohne Checkbox, ETag vorhanden). Der Datensatz auf data.gv.at (919d40b2…) ist ein ÖBB-GTFS von 2019 und wird nicht genutzt. Gemessen: WL 468.334 Fahrten mit 8,9 Mio. Halte-Zeilen, aber nur 12.759 Fahrtmuster; ÖBB 174.000 Halte-Zeilen, Zugnummer in `trip_short_name`, Gleis in `platform_code`. Beide verwenden DHID `at:49:NNNN`, daraus ergibt sich die DIVA (60200000 + NNNN). Von den ÖBB-Fahrten bleiben nur jene mit Halt in Wien oder an einer Badner-Bahn-Station. Die ÖBB-„Zugfahrten“-Daten (VO 2024/490) sind für eine spätere eigene Pünktlichkeitsstatistik vorgemerkt (Punkt 5 unten).

## 6. Bewertung und mögliche Folgeaufträge

Reihenfolge nach Nutzen im Verhältnis zum Aufwand; jeder Punkt wäre ein eigener Auftrag mit eigener ADR.

| #   | Vorhaben                                 | Quelle                                                | Nutzen für öffi.at                                                                           | Aufwand / Risiko                                                                                                                                                     |
| --- | ---------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Österreichweites Haltestellenverzeichnis | Mobilitätsverbünde Haltestellen (46/47)               | Grundlage für Haltestellen außerhalb Wiens, Suche, Karte                                     | mittel; Identität/Abgleich mit `stops` und `monitor_stations` ungelöst wie in [ADR-0013](./adr/0013-monitor-stop-identity.md); Namensnennung in der Oberfläche nötig |
| 2   | ÖBB-Stationsausstattung                  | ÖBB MMTIS-NeTEx                                       | Aufzüge, Rolltreppen etc. an Bahnhöfen als Ergänzung zu Störungs- und Barrierefreiheitsinfos | mittel; NeTEx-Parser nötig, Dateiinhalt ungeprüft (§5)                                                                                                               |
| 3   | Soll-Fahrplan (GTFS)                     | Verbünde (52–58, 69) und Eisenbahn (66) bzw. ÖBB-GTFS | Abfahrten ohne Echtzeit außerhalb Wiens, Basis für Routenplanung (ROADMAP)                   | hoch; großes Datenvolumen, neues Modul, Importjob, hoher Speicherbedarf; Abgrenzung zum WL-Echtzeitmonitor                                                           |
| 4   | Klimatisierung bei ÖBB-Zügen             | ÖBB Fahrzeuge Personenverkehr                         | ergänzt das Klima-Merkmal des WL-Abfahrtsmonitors                                            | ohne Fahrt→Baureihe-Zuordnung nur als allgemeine Info je Baureihe möglich; keine fahrtgenaue Anzeige — erst nach Klärung der offenen Frage in §5 sinnvoll            |
| 5   | Pünktlichkeits-/Ausfallstatistik         | ÖBB „Zugfahrten“-CSV                                  | Rückblick, z. B. auf Linienseiten                                                            | gering bis mittel; fachlich neues Thema außerhalb des bisherigen Scopes                                                                                              |

Empfehlung: Vor jedem dieser Aufträge zuerst die offenen Fragen zu Downloadweg und Lizenzvertrag klären (§5), dann mit Punkt 1 beginnen.

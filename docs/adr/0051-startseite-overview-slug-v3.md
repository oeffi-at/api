# ADR-0051: Startseite serverseitig rendern, `GET /v1/overview`, Slug v3

- Status: Accepted
- Datum: 2026-12-04

## Kontext

**Startseite.** Die Startseite von wien.öffi.at ist vorgerendert und enthält keine Daten. Der Browser lädt danach alle aktiven Meldungen seitenweise (`GET /v1/disruptions?status=active&per_page=100`, Seite 1 zuerst, dann der Rest) in voller Form, dazu `/v1/lines`, `/v1/context` (zweimal: Live-Abgleich und Fußzeile) und `/v1/editorial-notices`. Ändert sich die Kontext-Revision, lädt der Live-Abgleich wieder alles.

Messung vom 2026-12-04 (Task 1, lokal, 105 echte aktive Meldungen vom 03.12., Handy-Fenster, Median aus 5 Läufen; Skripte in `api-ueberarbeitung/messung/`):

|                                     | ohne Drosselung | mobil (Slow 4G, CPU 4×) |
| ----------------------------------- | --------------- | ----------------------- |
| API-Abrufe                          | 6               | 6                       |
| Meldungsliste übertragen / entpackt | 21,9 / 171,8 KB | gleich                  |
| erste Meldung sichtbar              | 315 ms          | 3 859 ms                |
| davon nur Platzhalter               | 202 ms          | 3 020 ms                |

Gegen Produktion (wien.öffi.at, 89 aktive Meldungen, 33 KB übertragen / 248 KB entpackt) erscheint die erste Meldung ohne Drosselung nach 2,3 s, gedrosselt nach 4,1 s, jeweils 1,2–1,5 s nach dem leeren Gerüst. Auf dem Handy sieht man also mehrere Sekunden nur Platzhalter. Ab 101 aktiven Meldungen kommt eine zweite Abrufrunde dazu.

**Slugs.** Schema v2 (ADR-0041) ist `<linien>-<titel-kern>-<YYYY-MM-DD>[-<n>]`. Analyse der letzten 90 Tage in Produktion: 19 % aller neuen Meldungen haben ein Kollisionssuffix (bis `-19`, `u6-betriebsstoerung-2026-11-30-3`). Ohne Startzeit fehlt das Datum, die Suffixe zählen dann über Monate hoch (`u3-johnstrasse-446`). Aufzüge tragen das Datum des nächsten Reparaturfensters, oft in der Zukunft (`u6-tscherttegasse-2026-11-26-3`, angelegt am 08.11.). Bei mehreren Linien entstehen lange, teils doppelte Präfixe (`63a-8a-8a-63a-rettungseinsatz-2026-09`).

## Entscheidung

### 1. Startseite serverseitig rendern

- Die Startseite (`/`) und `/embed/stoerungen` bekommen im Frontend eine Server-`load`. Der Node-Server des Frontends holt die Daten aus `GET /v1/overview` und rendert die Liste ins HTML. Der Browser übernimmt die Daten beim Hydrieren, ohne sie erneut zu laden.
- Der Frontend-Server hält die letzte Antwort kurz im Speicher (Richtwert 10 s) und fragt die API mit `If-None-Match` ab. So bleibt die Last auf der API unabhängig von der Besucherzahl gering, auch weil alle SSR-Abrufe von einer IP kommen.
- Ist die API nicht erreichbar, rendert der Server die Seite mit der letzten bekannten Antwort und dem Hinweis „Stand von …“; gibt es keine, wie heute mit Platzhaltern und Abruf im Browser.
- Der Live-Abgleich im Browser fragt weiter alle 30 s `/v1/context`. Ändert sich die Revision, lädt er `/v1/overview` mit `If-None-Match` neu. Den Kontext füllt der Server aus derselben Antwort vor, die Fußzeile (oeffi#150) braucht dann keinen eigenen Abruf.

### 2. `GET /v1/overview`

- Eine Antwort mit allem, was die Startseite zum ersten Rendern braucht: alle aktiven Meldungen in schlanker Form (`DisruptionSummary`, Feldliste aus Task 3), alle Linien, den Kontext (inkl. `revision` und `api_version`) und die globalen redaktionellen Hinweise.
- Keine Pagination. Eine feste Obergrenze (Richtwert 1 000 Meldungen) schützt vor Ausreißern; wird sie erreicht, sagt die Antwort das (`truncated: true`).
- `DisruptionSummary` ist eine echte Teilmenge der vollen Form mit denselben Werten. Sie entsteht aus `toPublicDisruption`, es gibt keine zweite Fachlogik.
- Schwaches `ETag` als Hash über die ganze Antwort ohne `context.server_time`. So ändert es sich auch, wenn ein redaktioneller Hinweis an seiner Gültigkeitsgrenze erscheint oder eine Linie dazukommt, nicht nur bei neuer Revision. `If-None-Match` mit gleichem Wert ergibt `304` ohne Body. `Cache-Control: public, max-age=0, must-revalidate`.
- Gecacht wie die übrigen Endpunkte (Redis, wenn `REDIS_URL` gesetzt ist): die Meldungen unter einem Schlüssel mit der Revision, die Linien wie `GET /v1/lines`, der Kontext über denselben Eintrag wie `GET /v1/context`. Die redaktionellen Hinweise bleiben ungecacht wie bisher.
- Feldbedarf (Task 3): weggelassen sind nur `operator`, `source_url`, `resume_time`, `confirmation_count`, `description_html` (auch in `translations.en`) und die Mitgliederliste des Vorfalls. Fundstellen und Begründung stehen in `src/api/v1/disruption-summary.ts`.
- Der Endpunkt ist additiv in `/v1`. `GET /v1/disruptions` bleibt unverändert für Archiv, Linien- und Haltestellenseiten.

### 3. ETag auf bestehenden Listen

`GET /v1/disruptions` und `GET /v1/lines` bekommen ebenfalls `ETag`/`304` nach demselben Muster wie `GET /v1/map` (ADR-0011). Das hilft dem Live-Abgleich auf den übrigen Seiten.

### 4. Slug v3 für neue Meldungen

Format: `<linie>-<YYYY-MM-DD>-<code>`

- **Linie:** die erste Linie. Nennt der Titel Linien als Präfix („48A, 52: Polizeieinsatz“), gilt die erste dort; sonst die erste aus `impacts`; fehlt beides, ein Linienpräfix aus dem Titel. Ohne Linie: `oebb` für ÖBB, sonst `info`. Klein geschrieben, wie in v2 transliteriert (ß → ss, Umlaute → ae/oe/ue), höchstens 12 Zeichen. Die Badner Bahn heißt `wlb` (wie ihre Linienseite).
- **Datum:** Tag der ersten Sichtung (`first_seen_at`) in Wiener Zeit. Immer vorhanden, nie in der Zukunft, ändert sich nicht.
- **Linie im Titelpräfix (Umsetzung):** Als Linie zählt das erste Präfix-Wort nur, wenn es eine Linie der Meldung ist oder eine Ziffer enthält; „Info: …“ ist also keine Linie. „Rufbus“/„SEV“ davor fällt weg (`n24`).
- **Code:** 5 zufällige Zeichen aus `23456789bcdfghjkmnpqrstvwxz` (27 Zeichen, keine Vokale, keine verwechselbaren Zeichen wie 0/o, 1/l). Das ergibt 14,3 Mio. Codes. Bei rund 44 000 Meldungen im Jahr reicht das sehr lange; ein eindeutiger Teilindex auf den Code (`disruptions_slug_v3_code_idx`, nur über v3-Slugs, Migration `20261205130000`) stellt Eindeutigkeit sicher, bei einer Kollision wird neu gewürfelt. Ohne Vokale entstehen keine Wörter. Weil der Code zufällig ist, verrät er nichts über die Zahl der Meldungen. Der Code allein findet die Meldung (für „Problem melden“ und Rückfragen).
- **Titel:** steht nicht mehr in der URL. Die Vorschau in Messengern zeigt Titel und Bild aus den OG-Daten.

Beispiele aus echten Meldungen (heutiger Slug → v3, Code beispielhaft):

| Meldung                                          | heute (v2)                              | v3                      |
| ------------------------------------------------ | --------------------------------------- | ----------------------- |
| „U6: Betriebsstörung“, 30.11.                    | `u6-betriebsstoerung-2026-11-30-3`      | `u6-2026-11-30-k7m3x`   |
| „48A, 52: Polizeieinsatz“, 20.10.                | `48a-52-polizeieinsatz-2026-10-20`      | `48a-2026-10-20-fksxb`  |
| „8A, 63A: Rettungseinsatz“, 20.09.               | `63a-8a-8a-63a-rettungseinsatz-2026-09` | `8a-2026-09-20-nbwkh`   |
| Aufzug Tscherttegasse (U6), gesehen 08.11.       | `u6-tscherttegasse-2026-11-26-3`        | `u6-2026-11-08-vfnfv`   |
| Aufzug Laurenzgasse (1, 62, Badner Bahn), 16.10. | `1-62-wlb-laurenzgasse-2026-10-29-2`    | `1-2026-10-16-cct7h`    |
| ÖBB „Liesing - Mödling (13.11.2026)“             | `liesing-moedling`                      | `oebb-2026-11-13-wvfrz` |
| ÖBB „Österreich (26.11.2026)“                    | `oesterreich`                           | `oebb-2026-11-26-tp48z` |

### 5. Bestehende Adressen bleiben

- Nur neue Meldungen bekommen v3. Bestehende `public_id`s (Legacy-Zahl, v1, v2) bleiben unverändert und erreichbar, ohne Weiterleitungen und ohne Umbenennung.
- Vorfälle (ADR-0047) haben als ID den Slug ihrer ersten Meldung. Neue Vorfälle bekommen dadurch automatisch v3, ohne eigene Regel.
- Zusammengelegte Meldungen (#84, #87, #95) leiten wie heute auf die überlebende Meldung weiter.
- Feeds (GUID, Link), Sitemap, OG-Bilder und „Problem melden“ nutzen den Slug als undurchsichtigen Text und bleiben unverändert. Feed-GUIDs ändern sich nicht, weil alte Slugs bleiben.

## Folgen

- Das Frontend wechselt auf der Startseite von Vorrendern auf SSR; der Node-Server macht dafür pro 10 s höchstens einen Abruf an die API.
- Die API bekommt einen Endpunkt mehr, dessen Form mit der Startseite wächst. Neue Felder kommen nur dazu, wenn die Startseite sie anzeigt.
- Slugs werden kürzer und tragen keinen Titel mehr; das Suffix `-2`, `-3` fällt für neue Meldungen weg.
- Ob ein Delta-Abruf („nur Geänderte seit Revision X“) nötig ist, entscheiden wir nach der zweiten Messung (Task 9).

## Verworfen

- **Vorrendern mit Daten zur Build-Zeit:** veraltet sofort; die Startseite zeigt Live-Daten.
- **`per_page` erhöhen statt neuem Endpunkt:** spart eine Abrufrunde, aber nicht die volle Form, die zusätzlichen Abrufe und das Warten auf JavaScript.
- **Ein `/v2`:** `/v1` wird schrittweise und additiv bereinigt (Entscheidung 2026-12-03).
- **Tageszähler oder fortlaufende Nummer im Slug:** ein Tageszähler je Linie braucht eine Sperre beim Anlegen und ist ohne Linie und Datum nicht eindeutig; eine fortlaufende Nummer verrät das Volumen.
- **Bis zu drei Linien im Slug wie in v2:** macht Adressen lang und doppelt sich mit dem Titel; 86 % der Meldungen haben ohnehin nur eine Linie.
- **Alte Slugs umbenennen und weiterleiten:** bricht geteilte Links und Feed-GUIDs ohne Gewinn.

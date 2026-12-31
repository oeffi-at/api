# ADR-0045: Datenvorfall Juni 2024 — kurzlebige Fahrt-Meldungen im Feed

- **Status**: Accepted
- **Datum**: 2026-11-09
- **Bezug**: [ADR-0015](./0015-duplicate-consolidation.md), [ADR-0043](./0043-disruption-statistics.md)

## Kontext

`GET /v1/disruptions/stats` (ADR-0043) zeigte für Juni 2024 rund 212.000 Störungen, das Vielfache jedes anderen Monats. Schon bei der Analyse des Legacy-Dumps fiel auf, dass 2024 mit 288.658 Zeilen mehr als das Vierfache der Nachbarjahre hat, die Ursache war nicht untersucht.

Die Untersuchung lief mit lesenden Wartungs-CLIs (`analyze-disruption-volume`, `report-legacy-wlid-duplicates`) gegen die eigene Datenbank und die Daten des Vorgängersystems. Befunde:

1. **Die Statistik rechnet richtig.** Die Zeilen waren so in den Altdaten. Die History-Migration übernimmt die Originalzeitstempel und kann kein solches Muster erzeugen.
2. **Ein Vorfall von einer Woche.** 210.492 von 212.118 Störungen des Monats (99,2 %) liegen zwischen dem 18. und 25.06.2024. Beginn: 18.06.2024 16:40 Wiener Zeit (Lauf mit 209 neuen Zeilen, davor 1 Zeile), Ende: 25.06.2024 17:11 (letzte Zeile 17:11:39), also 7 Tage und etwa 32 Minuten. Im Altsystem sind es an normalen Tagen 25 bis 66 Zeilen aus 24 bis 61 verschiedenen `wl_id`s, im Vorfall 9.755 bis 35.941 Zeilen pro Tag aus rund 5.000 verschiedenen `wl_id`s.
3. **Kurzlebige, fahrtbezogene Meldungen.** Rund 70 % der Zeilen wurden innerhalb von 15 Minuten beendet, rund 99 % innerhalb einer Stunde. Die Titel nennen Uhrzeit und Ziel: „Stau in Zufahrt bei Linie 5 um 16:35 nach Praterstern S U“, „Linie 13A um 16:37 nach Kolschitzkygasse wird kurz geführt“, am Ende der Woche englisch („Line 6 at 17:21 to Burggasse, Stadthalle U in congestion“).
4. **Keine Duplikate und kein Importfehler.** Eine `wl_id` ist ein Platz im WL-Feed, kein Ereignis. Das Altsystem erkennt eine Meldung über `wl_id = ? AND deleted = 0`, eine verschwundene und wieder aufgetauchte Meldung wird absichtlich zu einer neuen Zeile. In der gesamten Historie gehören 88 % der Zeilen zu `wl_id`s mit mehreren Zeilen, und **nie** waren zwei Zeilen derselben `wl_id` gleichzeitig aktiv. Der Import kann keine `wl_id`s erfinden: Die Daten standen in den Eingangsdaten.
5. **Ursache offen.** Ob WL in dieser Woche automatisch erzeugte Fahrt-Meldungen im Feed hatte oder der Abruf damals etwas anderes lieferte, ist nicht belegt.
6. **Danach ist es normal.** Ab Juli 2024 liegen die Monate meist bei 7.000 bis 12.000 Zeilen mit überwiegend langer Lebensdauer (Ausreißer Januar 2025, siehe Konsequenzen). Das ist der Bereich von 2021/22; auffällig niedrig war die Phase von November 2023 bis Mai 2024 mit etwa 1.500 bis 2.100 Zeilen pro Monat.

## Entscheidung

1. **Die Zeilen des Vorfalls werden aus unserer Datenbank entfernt**, nicht nur in der Statistik ausgeklammert. Fenster: `first_seen_at` ab `2024-06-18T14:40:00Z` bis vor `2024-06-25T15:12:00Z`, Provider `wiener-linien`; die Grenzen stehen als Konstante in `src/modules/disruptions/domain/incident-window.ts`.
2. **Regel: nur Zeilen mit einer Lebensdauer unter 60 Minuten** (`deleted_at - first_seen_at`). So bleiben praktisch alle echten, länger laufenden Meldungen des Fensters erhalten.
3. **Werkzeug** `purge-incident-disruptions`: Dry-Run als Standard. Das Fenster lässt sich nur verkleinern.
4. **Ergebnis:** 206.688 Störungen entfernt samt Versionen und Verweisen. Der Juni 2024 steht danach bei **5.443** statt 212.118 Störungen.
5. **Bewusst stehen geblieben** sind die 3.059 Zeilen des Fensters mit einer Lebensdauer ab einer Stunde: darunter rund 400 echte Meldungen und etwa 2.600 Zeilen des Vorfalls. Der Juni 2024 zeigt deshalb vom 19. bis 25.06. noch eine kleine Erhöhung.
6. **Keine Ausnahme in der Statistik.** Es gibt weder einen Filter noch eine Sonderregel in `GET /v1/disruptions/stats`.

## Konsequenzen

- Die Seiten der entfernten Meldungen liefern 404, ihre Weiterleitungen sind mit gelöscht.
- Ein erneuter Lauf der einmaligen Legacy-History-Migration würde die Zeilen wieder einspielen. Sie ist abgeschlossen und wird nicht wiederholt.
- **Bekannte Einschränkung der Zählweise (nicht bereinigt):** Der Feed liefert eine netzweite Meldung je betroffener Haltestelle als eigene Zeile, die Statistik zählt Zeilen. Eine einzelne Meldung zählt dadurch vielfach, etwa die U1-Meldungen mit je 140 Zeilen. Beispiel Januar 2025: Zwei Glatteis-Warnungen an zwei Tagen ergeben 9.216 von 17.164 Zeilen des Monats. Das sind echte Daten. Ob die Statistik künftig Ereignisse statt Zeilen zählen soll, ist offen und braucht eine eigene Entscheidung.
- Die Analysewerkzeuge bleiben als lesende Wartungs-CLIs erhalten und eignen sich für künftige Auffälligkeiten. Ein weiterer Vorfall bräuchte ein eigenes Fenster in `incident-window.ts` und einen eigenen PR.
- Die Ursache bleibt offen.

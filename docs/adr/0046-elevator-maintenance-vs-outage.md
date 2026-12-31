# ADR-0046: Aufzugswartung und Aufzugsstörung unterscheiden (`elevator_notice`)

- **Status**: Accepted
- **Datum**: 2026-11-19
- **Bezug**: [ADR-0003](./0003-disruption-kind-as-stored-field.md), [ADR-0039](./0039-curated-english-category-titles.md)

## Kontext

`kind: "elevator"` fasst zwei verschiedene Arten von Meldungen zusammen. Das Frontend zeigt sie bisher gleich, etwa in der Übersicht `?types=elevator`. Für Fahrgäste ist der Unterschied wichtig: Ein geplanter Wartungstermin ist etwas anderes als ein Aufzug, der gerade ausgefallen ist.

Die Wiener Linien liefern Aufzugsmeldungen über zwei Feeds, jeweils mit eigenem Kategorienamen:

- `newsList`, Kategorie `-1` „Aufzugsservice“. Diese Einträge tragen ein eigenes Zeitfenster (`attributes.ausVon`/`ausBis`), den geplanten Servicetermin.
- `trafficInfoList`, Kategorie `1` „Aufzugsstörungen“ (historisch auch `9701`, gleicher Name).

Die Unterscheidung steckt also in der Quelle selbst, als Kategorie. Der Freitext (`kind_meta.reason`/`status`) folgt keinem bekannten, festen Vokabular und wird dafür nicht herangezogen.

## Entscheidung

- `Disruption` bekommt das additive Feld `elevator_notice: "maintenance" | "outage" | null`.
- Es wird zur Lesezeit aus der Kategorie abgeleitet (`src/modules/disruptions/domain/elevator-notice.ts`): `-1` → `maintenance`, `1` und `9701` → `outage`.
- `null` für jede andere `kind` und für einen Aufzug aus einer unbekannten Kategorie. Geraten wird nicht.
- Keine Migration, kein Backfill, kein Filterparameter. Ein Filter `types=elevator_maintenance` o. Ä. kann später additiv folgen, wenn er gebraucht wird.

## Offene Punkte

- Die Zuordnung beruht auf den Kategorienamen der Quelle und auf dem Zeitfenster der `newsList`-Einträge. Gegen eine aktuelle Live-Stichprobe ist sie in dieser Aufgabe nicht geprüft, weil die Feeds aus der Arbeitsumgebung nicht erreichbar waren. Sollte die `newsList` unter „Aufzugsservice“ auch ungeplante Ausfälle führen, muss die Regel nachgeschärft werden.

## Verworfene Alternativen

- **Textmuster auf `reason`/`status`** („Wartung“, „Reparatur“, …): ohne verifiziertes Vokabular eine erfundene Klassifikation, und sie bräche bei jeder Formulierungsänderung.
- **Neue `kind`-Werte** (`elevator_maintenance`/`elevator_outage`): bricht den bestehenden Vertrag und alle Filter auf `kind=elevator`.
- **Ableitung im Frontend aus `category_id`**: provider-spezifische IDs gehören nicht in Clientlogik (PROJECT_GUIDE §4).

## Konsequenzen

- Der Vertrag wächst additiv; bestehende Clients ignorieren das Feld.
- Gecachte Antworten (ADR-0021) enthalten das Feld spätestens nach der nächsten Namensraum-Invalidierung durch einen Import.

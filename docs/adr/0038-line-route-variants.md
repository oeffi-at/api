# ADR-0038: Linienverlauf — Duplikate, Primary-Variante, Relation, richtungslose Patterns

- **Status**: Accepted
- **Datum**: 2026-09-27
- **Bezug**: [ADR-0025](./0025-monitor-line-route.md), [ADR-0033](./0033-wl-ogd-source-migration.md)

## Kontext

`GET /v1/monitor/lines/{line}/route` gab jede `(LineID, PatternID)`-Kombination aus `fahrwegverlaeufe.csv` als gleichwertige Variante aus. Ausgewertet wurde die echte OGD-Datei vom 2026-09-27.

- **U3:** Neben den Richtungen 1 und 2 gab es das richtungslose Ein-Station-Pattern 3. Es landete als dritte „Richtung" Ottakring → Ottakring.
- **25:** 57 Patterns, darunter exakte Duplikate (108/176/209, 881/887).
- **18:** 177 Patterns mit 11 Duplikatgruppen, Schleifen und Betriebshof-Anbindungen.
- **„Längste Variante" als Primary ist fachlich falsch:**
  - 25 → Aspern, Oberdorfstraße → Aspern Nord
  - 18 → 51-Stop-Pattern ab Rudolfsheim
  - 2 → Dornbach → Kagran
  - ebenso bei O, 1, 71 und 43
- **20 Linien haben nur richtungslose Daten** (Rufbusse, 150, 844, 849).

## Entscheidung

**Rohdaten bleiben vollständig.** `monitor_platforms` speichert weiter jede Pattern-Zeile unverändert. Alles Folgende ist eine **Anzeige-Normalisierung beim Lesen** (`line-route-builder.ts`), keine Quelldatenaussage. Es gibt keine Migration.

### Richtungslose Patterns

- `directions[]` enthält nur explizite Richtungen aus der Quelle.
- Ein richtungsloses Pattern, das keine exakte Kopie eines gerichteten ist, kommt in `unassigned_variants`, wenn die Linie gerichtete Daten hat. Solche Kopien entfernt schon die bisherige Regel aus ADR-0025.
- Es gibt keine Zuordnung zu Richtung 1 oder 2 über gemeinsame Stops.
- **Fallback:** Hat eine Linie überhaupt keine gerichteten Daten, bleibt eine Richtung `code: ""` mit `directed: false`. Die Linie bleibt sichtbar.

### Exakte Duplikate

- **Signatur:** Quell-Linie (`wl_line_id`) plus die geordnete Folge der Stationsbesuche.
  - Wiederholte Besuche bleiben erhalten.
  - Mehrere Steige an derselben Position zählen als ein Besuch.
- Es wird nie allein nach PatternID dedupliziert.
- Die niedrigste PatternID repräsentiert die Gruppe.
- `source_pattern_ids` enthält alle zusammengeführten IDs; RBLs und Steige werden je Position vereinigt.

### Primary-Variante

**Auswahl:** je Richtung die niedrigste numerische PatternID unter den validen Varianten (nicht ambiguous, mindestens zwei Stops).

**Plausibilitätsprüfung:** Die Primaries beider Richtungen haben vertauschte Endpunkte und teilen mindestens 80 % ihrer Stationen.

| Ergebnis                                     | `primary_basis`                                    |
| -------------------------------------------- | -------------------------------------------------- |
| Prüfung bestanden                            | `lowest_pattern_id_mirrored`                       |
| Prüfung nicht bestanden oder nicht anwendbar | `lowest_pattern_id_unmirrored`                     |
| Altbestand ohne PatternID                    | `longest_variant_fallback` (Tie-Break über die id) |

Die Prüfung ändert die Auswahl **nicht**.

**Ausdrücklich festgehalten:**

- PatternID hat laut Quelle **keine garantierte fachliche Bedeutung**.
- „Niedrigste PatternID = Stammstrecke" ist eine **empirisch beobachtete Konvention des Datensatzes vom 2026-09-27**. Sie war in allen Stichproben fachlich richtig und ist bei 177 von 180 gerichteten Linien gespiegelt. Die Ausnahmen 12, 37 und N31 sind asymmetrische Linienführungen.
- Die Spiegelprüfung erhöht die Plausibilität, **beweist aber nicht**, dass die gewählte Route die Stammstrecke ist.
- Sie schützt nicht zuverlässig gegen eine Neunummerierung: Viele Sonderpatterns (Verlängerungen, Umleitungen) sind ebenfalls perfekt gespiegelt.

**Warum keine rein strukturelle Auswahl.** Geprüft über alle 180 gerichteten Linien wählt ein „bestes Hin/Rück-Paar" aus den Stopfolgen allein je nach Bewertung bei 72 bis 115 Linien eine andere Primary. In den Stichproben ist diese fachlich falsch, etwa 25 → Aspern Nord, 2 → Kagran, 71 → Praterstern. Ohne Fahrtenhäufigkeiten ist die Stammstrecke aus der Struktur nicht zuverlässig ableitbar.

### Relation zur Primary

Die Relation wird ausschließlich aus der Stopfolge abgeleitet:

| `relation` | Bedeutung                                                                  |
| ---------- | -------------------------------------------------------------------------- |
| `primary`  | die Primary selbst                                                         |
| `short`    | zusammenhängender Teil der Primary                                         |
| `branch`   | teilt mindestens zwei aufeinanderfolgende Stops, verlässt die Primary aber |
| `other`    | alles andere, auch Ein-Stop-Varianten und ambiguous                        |

Es gibt keine Aussagen über den Zweck einer Fahrt wie „Depotfahrt" oder „Einziehfahrt".

**Weitere Metadaten:**

- `is_primary`, `from`, `to` und `label` („from → to") pro Variante.
- Sortierung der Varianten: primary, short, branch, other; dann nach Stopzahl absteigend, dann nach PatternID.
- Sortierung der Richtungen: nach `code`, numerische Codes numerisch zuerst („1", „2", …), danach alle anderen. Die Reihenfolge hängt nicht von der Zeilenreihenfolge der DB ab.

**Ergebnis auf den Fixtures:**

| Linie | Patterns | Varianten | davon primary / short / branch / other | unzugeordnet |
| ----- | -------- | --------- | -------------------------------------- | ------------ |
| U3    | 5        | 2         | 2 / 0 / 0 / 0                          | 1            |
| 25    | 57       | 46        | 2 / 5 / 28 / 11                        | 0            |
| 18    | 177      | 164       | 2 / 9 / 122 / 31                       | 0            |

Pro Richtung gibt es genau eine Primary.

### Drift-Check bei Static-Data-Updates

`run-monitor-static-import.ts` vergleicht die Primaries vor und nach jedem `fahrwegverlaeufe`-Import (`line-route-drift.ts`, mit derselben Builder-Logik). Gezählt werden:

- geänderte Primary-Endpunkte;
- neue PatternIDs bei gleichen Endpunkten, ein Hinweis auf Neunummerierung;
- Wechsel von mirrored auf unmirrored (und zurück);
- entfallene gerichtete Richtungen einer weiterhin vorhandenen Linie;
- neue und entfallene Linien, mit Namen.

**Ausgabe:**

- Jeder Lauf protokolliert die Zählung.
- Wird ein Schwellwert überschritten, gibt es eine Warnung im Log und eine Zusammenfassung in `import_runs.message`. Schwellwerte:
  - mehr als 10 % der verglichenen Richtungen mit geänderten Endpunkten oder PatternID-Paaren, oder
  - mindestens 3 Wechsel auf unmirrored, oder
  - mindestens eine entfallene Linie oder entfallene Richtung. Das wird auch geprüft, wenn keine Richtung mehr vergleichbar ist; der Deletion-Guard stoppt nur große Ausfälle.
- Neue Linien allein lösen keine Warnung aus, stehen aber in der Meldung.
- Es wird **nichts automatisch korrigiert**, und es wird nicht anhand anderer gespiegelter Patterns geraten.

**Harte Regressionen:** Die Fixtures U3, 25 und 18 (`src/modules/monitor/domain/fixtures/`, echte OGD-Auszüge) prüfen die Endpunkte der Primary exakt.

### Vertrag

Die Erweiterungen sind additiv:

- Variante: `is_primary`, `relation`, `from`, `to`, `source_pattern_ids`
- Richtung: `directed`, `primary_basis`
- `data.unassigned_variants`
- `label` einer Variante ist jetzt befüllt (bisher immer `null`).
- Der Cache-Key wechselt auf `line-route:v3`.

## Konsequenzen

- **Für das Frontend (`oeffi`):**
  - Bei gerichteten Linien entfällt die Richtung `""`.
  - Die Reihenfolge der Varianten ist jetzt fachlich sortiert.
  - `is_primary` bzw. `relation` erlauben, Kurzführungen und Äste einzuklappen.
- **Weiterhin viele Varianten.** Linie 18 hat weiterhin 164 Varianten, jetzt aber eindeutig klassifiziert.
- **Fallback bei rein richtungslosen Linien:** Die niedrigste PatternID ist Primary (`unmirrored`), das Rückwärts-Pattern ist meist `other`.

## Future Work

Robust wäre eine Auswahl der Primary über **Fahrtenhäufigkeiten pro Pattern bzw. Shape aus dem WL-GTFS**. Das ist eine neue Datenquelle und nicht Teil dieses Auftrags. Siehe auch ADR-0033, Alternativen.

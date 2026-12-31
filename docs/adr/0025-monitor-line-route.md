# ADR-0025: Abfahrtsmonitor — schematischer Linienverlauf (`GET /v1/monitor/lines/{line}/route`)

- **Status**: Accepted
- **Datum**: 2026-09-16

## Nachtrag (2026-09-19): Quellenwechsel

Die hier auditierte Quelle (`data.wien.gv.at`s `steige.csv`, `RICHTUNG`/`REIHENFOLGE`) ist
seit 2020-01-10 eingefroren und wurde durch die aktuell gepflegte Quelle unter
`wienerlinien.at/ogd_realtime/doku/ogd/` ersetzt — siehe
[ADR-0033](./0033-wl-ogd-source-migration.md). Die Linie↔Haltepunkt-Zuordnung samt
Richtung/Reihenfolge kommt jetzt aus `fahrwegverlaeufe.csv` statt aus `steige.csv`, aber
`monitor_platforms.wl_line_id`/`direction`/`sort_order` behalten dieselbe Bedeutung und
werden von der hier beschriebenen Gruppierungslogik (`line-route-builder.ts`) unverändert
konsumiert — dieser ADR bleibt inhaltlich gültig. Einzige beobachtbare Änderung:
`direction`-Werte sind jetzt `"1"`/`"2"` (teils leer) statt `"H"`/`"R"`; die
Gruppierungslogik gruppiert bereits nach dem, was tatsächlich vorkommt (§2, Schritt 1),
nicht hartkodiert, und ist davon nicht betroffen.

## Kontext

öffi.at soll pro Wiener-Linien-Linie eine schematische Haltestellenverlauf-Seite bekommen
(`/linie/u4/` im Frontend, separate, spätere Aufgabe). Dieser erste Schritt
umfasst ausschließlich **Phase 0 (Daten-Audit) und PR 1 (Backend-Endpoint)** — kein
Frontend, keine späteren PRs.

Datenbasis existiert bereits: `monitor_stations`/`monitor_platforms`
([ADR-0013](./0013-monitor-stop-identity.md)), importiert aus Wiener Linien' eigenen
`haltestellen.csv`/`steige.csv`/`linien.csv`. `steige.csv` trägt bereits `RICHTUNG` und
`REIHENFOLGE` pro Steig — die Rohdaten für eine geordnete Haltestellenliste sind also
vorhanden, sofern sie sich tatsächlich eindeutig zu einer linearen Reihenfolge sortieren
lassen (Vorgabe: _"Keine Heuristik als gesicherte Wahrheit behandeln. Datenkonflikte
zuerst messen."_).

## Audit (Phase 0)

Live gegen die tatsächlichen, aktuellen CSVs von `data.wien.gv.at` geprüft (dieselben
URLs wie `WL_MONITOR_*_CSV_URL` in `platform/config/env.ts`), nicht gegen die
`fixtures/wl_monitor_*_sample.csv`-Dateien (drei bis vier Zeilen, bewusst nicht
repräsentativ — dienen nur `monitor-static-mapping.test.ts`).

**Ergebnis für U4** (als Referenzlinie aus dem Plan): 20 Stationen je Richtung,
`REIHENFOLGE` streng monoton steigend 1..21 (H) bzw. mit Lücken (`H` überspringt 13, `R`
überspringt 10) — keine doppelten Werte, keine wiederholte Station. Rekonstruiert korrekt
Hütteldorf → … → Heiligenstadt. **Lücken in `REIHENFOLGE` sind normal** und dürfen nicht
als Stationsanzahl interpretiert werden.

**`RICHTUNG`** ist in der Praxis exakt binär (`"H"`/`"R"`, 3676 bzw. 3686 von insgesamt
7362 Steig-Zeilen) — das Backend darf sich trotzdem nicht auf genau diese beiden Werte
verlassen, sondern muss gruppieren, was tatsächlich vorkommt.

**Echter Konfliktfall gefunden und ursachengeklärt**: 192 distinkte `BEZEICHNUNG`-Werte
(Linien-Anzeigenamen) verteilen sich auf 197 distinkte `LINIEN_ID`s. 5 Namen — `41A`,
`86A`, `89A`, `N24`, `N35` — decken **je zwei** `LINIEN_ID`s ab: eine reguläre Buslinie
und eine Rufbus-Variante (`VERKEHRSMITTEL` `pt_RufbusTag`/`Pt_RufbusNacht`), jede mit
eigener, unabhängiger `1..N`-`REIHENFOLGE`. `monitor_platforms` persistierte bisher nur
den denormalisierten `line_name`-Anzeigetext und verwarf `FK_LINIEN_ID` beim Import
vollständig (siehe `monitor-static-mapping.ts`, `mapMonitorStaticBatch`) — eine Gruppierung
nach `(line_name, direction)` allein erzeugt für diese 10 von 383 `(line, direction)`-
Kombinationen (~2,6 %) daher echte doppelte `sort_order`-Werte. Die Stopplisten der beiden
Varianten reichen von identisch (`41A`, `86A`) bis unterschiedlich (`89A`, `N24`, `N35`).

**Ringlinien wiederholen Stationen legitim**: 89 von 383 `(line, direction)`-Gruppen haben
mindestens eine Station, die mehrfach vorkommt; in 51 davon taucht sogar dieselbe RBL an
zwei unterschiedlichen `sort_order`-Positionen auf (ein Bus, der real an derselben
physischen Haltestelle vorbeikommt). Eine naive Deduplizierung nach Station-ID wäre hier
falsch — die Antwort muss ein einfaches geordnetes Array mit erlaubten Wiederholungen
sein, kein nach Station dedupliziertes Set.

## Entscheidung

### 1. `wl_line_id` persistieren statt raten

Zwei Optionen standen zur Wahl: (a) `FK_LINIEN_ID` als echten Unterscheidungsschlüssel
persistieren, oder (b) die betroffenen ~10 Kombinationen nur als `ambiguous: true`
kennzeichnen, ohne Schema-Änderung. Gewählt wurde (a).

Migration `20260916120000_monitor_platform_wl_line_id.ts` fügt `monitor_platforms.wl_line_id`
(nullable `bigint`, nicht `integer`: die Fixture-Daten enthalten mit
`9999999999` selbst einen Wert außerhalb des int32-Bereichs, der einen ganzen Importlauf
zum Scheitern gebracht hätte) hinzu. `monitor-static-mapping.ts` parst `FK_LINIEN_ID`
bereits (`RawMonitorPlatform.linienId`) — es musste nur aufhören, den Wert nach der
Namensauflösung zu verwerfen. `run-monitor-static-import.ts` schreibt ihn über
`toWlLineId()` mit; `platform/database/db.ts` registriert dafür einen globalen
`pg`-Type-Parser (OID 20), damit `bigint`-Werte als normale JS-Zahl statt als String
zurückkommen (sicher, solange reale Werte deutlich unter `Number.MAX_SAFE_INTEGER`
bleiben). Rückwirkende Befüllung bestehender Zeilen passiert automatisch beim nächsten
regulären `job:import:wiener-linien-monitor-static`-Lauf (voller Upsert jeder aktiven
Plattform, keine manuelle Backfill-Migration).

Das ist **kein** Umbau des Monitor-Identitätsmodells (ADR-0013 bleibt unverändert gültig)
— nur ein zusätzliches, bereits vom Import geparstes Feld, das vorher verworfen wurde.

### 2. Gruppierungslogik (`modules/monitor/domain/line-route-builder.ts`)

Reine, DB-freie Funktion, unit-getestet mit den oben gefundenen Fällen:

1. Gruppieren nach `direction` (was tatsächlich vorkommt, nicht hartkodiert `"H"`/`"R"`).
2. Innerhalb einer Richtung nach `wl_line_id` gruppieren — das ist die Variante (Fall B
   des Plans, datenbasiert, kein Raten).
3. Innerhalb einer Variante nach `sort_order` sortieren (Tie-Break: Plattform-ID).
4. Läufe derselben Station **mit identischem `sort_order`** werden zu einem Stop
   zusammengefasst (`rbls[]`/`platform_labels[]`) — deckt mehrere Bahnsteige derselben
   Haltestelle an derselben Position ab. Bewusst nicht nur "benachbart nach dem
   Sortieren": eine Ringlinien-Wiederholung kann nach dem Sortieren
   direkt neben ihrem ersten Besuch landen, wenn eine dazwischenliegende Plattform
   gelöscht/gefiltert wurde — ohne den `sort_order`-Abgleich würde das fälschlich zwei
   echte Positionen zu einer verschmelzen und einen Stop stillschweigend verschlucken.
5. **Fall-C-Sicherheitsnetz**: kollidieren zwei Zeilen auf demselben `sort_order` bei
   unterschiedlicher, nicht zusammenführbarer Station, ist das ein echter
   Datenwiderspruch — die Variante wird als `ambiguous: true` mit leerer Stopliste
   ausgeliefert, nicht mit geratener Reihenfolge. In den aktuell geprüften Live-Daten
   nicht ausgelöst (nur durch den `wl_line_id`-Fix behoben), aber als Test abgedeckt,
   damit der Zweig nicht als toter Code missverstanden wird.
6. Richtungs-`label`/`from`/`to` leiten sich aus der ersten/letzten Station der
   **primären** Variante ab (die mit den meisten Stops) — eine Anzeigehilfe, keine
   Aussage über Datenidentität.

### 3. Endpoint

`GET /v1/monitor/lines/{line}/route` (`api/v1/monitor.route.ts`, gleiche Datei wie die
übrigen drei Abfahrtsmonitor-Endpunkte). `{line}` wird case-insensitiv aufgelöst
(`normalizeMonitorLineName` — trim + uppercase; es gab bisher keinen
Line-Name-Normalisierungshelfer im Backend). Keine Live-Abfahrten, keine Störungen in
dieser Antwort (beide bewusst auf spätere PRs verschoben). Farbe/Verkehrsmittel kommen
aus vorhandenen Metadaten: zuerst `lines`/`modes` über `listLines`, sonst — falls die
Linie noch nie in einer Störung auftauchte und daher keine `lines`-Zeile hat — Fallback
auf denselben `classifyLineMode`, den der Störungs-Import bereits für genau diesen Zweck
verwendet (kein zweiter Klassifikator). `lines.color` ist nach aktuellem Stand praktisch
immer `null` (nur der Kartenimport schreibt es); `modes.color_default` ist die Farbe, die
tatsächlich existiert.

Cache: `CACHE_NAMESPACES.monitor`, `cache.ttls.referenceSeconds` (5 Minuten) — dieselbe
Familie wie die Haltestellensuche, nicht die 15-Sekunden-Live-TTL. Kein Rate-Limit (reiner
DB-Read über kleine, statische Tabellen, wie die Haltestellensuche, im Gegensatz zu den
beiden Endpunkten, die tatsächlich Wiener Linien' Live-API anfragen).

## Konsequenzen

- Ein neues, nullable Feld auf `monitor_platforms` — keine Breaking Changes an
  bestehenden Verträgen (`/v1/monitor/stations*` unverändert).
- Die 5 bekannten Zwei-Varianten-Linien liefern ab dem nächsten Importlauf korrekt
  getrennte `variants[]` statt widersprüchlicher `sort_order`-Werte.
- Der `ambiguous`-Zweig bleibt ein aktiver Sicherheitsmechanismus für zukünftige,
  heute nicht beobachtete Datenwidersprüche — kein spekulatives Feature.
- Frontend-Integration (PR 2+) ist ausdrücklich nicht Teil dieser Aufgabe.

## Nachtrag (2026-09-27): Varianten, Primary, richtungslose Patterns — siehe ADR-0038

- Richtungslose Patterns bilden keine eigene Richtung mehr, wenn die Linie gerichtete Daten hat; sie stehen in `unassigned_variants`.
- Exakte Duplikate werden zusammengeführt.
- Die Primary ist nicht mehr die längste Variante, sondern die niedrigste PatternID. Das ist eine beobachtete Konvention mit Plausibilitätsprüfung, offengelegt in `primary_basis`.
- Jede weitere Variante erhält eine aus der Stopfolge abgeleitete `relation`.

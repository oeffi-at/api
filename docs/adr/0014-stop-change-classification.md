# ADR-0014: Klassifikation von Haltestellenverlegungen/-auflassungen (`is_stop_change`)

- **Status**: Accepted
- **Datum**: 2026-08-23

## Kontext

Nutzer-Feedback am produktiven Frontend: „100 aktive Störungen" ist für einen durchschnittlichen
Nutzer irreführend, wenn die meisten davon gar keine akuten Vorfälle sind, sondern Bauarbeiten,
Aufzugsmeldungen oder — seltener, aber real vorhanden — dauerhafte Haltestellenverlegungen/
-auflassungen. Der Wunsch: eine sichtbare Filter-Möglichkeit, die diese vier Fälle trennt.

Anders als `kind` (siehe ADR-0003) hat diese Unterscheidung **kein Legacy-Vorbild** —
`libs/Classification/DisruptionKindClassifier.php` enthält
elevator/construction/disruption-Regeln, aber an keiner Stelle eine eigene
Kategorie oder Titel-Heuristik für Haltestellenverlegungen/-auflassungen. Das ist genuin neue
Klassifikationslogik, keine Portierung.

Live-Datenbank-Check (2026-08-23, 116 aktive `kind=disruption`-Meldungen) fand genau 4 echte
Haltestellenänderungen, alle Kategorie 3 ("Störung Kurz"), erkennbar an Formulierungen wie
„Haltestelle ... verlegt nach ..." bzw. „Haltestelle ... aufgelassen":

```sql
select id, category_id, kind, title from disruptions
where status='active' and (title ilike '%aufgelassen%' or title ilike '%verlegt%');
```

Alle 4 Treffer enthalten sowohl das Wort „Haltestelle" als auch „aufgelassen"/„verlegt".
Daneben existieren mehrere separate, kurze Meldungen mit Titel „Kein Betrieb" (paarweise neben
„Gleisbauarbeiten"-Meldungen) — das sind temporäre, bauarbeitenbedingte Betriebspausen, **keine**
dauerhaften Haltestellenänderungen, und enthalten weder „Haltestelle" noch „aufgelassen"/„verlegt".

## Entscheidungen

### 1. Eigenes Boolean-Feld statt viertem `kind`-Wert

`is_stop_change` ist ein orthogonales Boolean-Flag auf `disruptions`, kein vierter Wert des
`kind`-Enums (`disruption`/`construction`/`elevator`). Grund: eine Haltestellenverlegung ist oft
_zugleich_ eine Bauarbeiten-Störung (z. B. „Haltestelle Stadionbrücke im Rahmen des
Straßenbahn-Neubaus ... aufgelassen" — real in den Daten) — kein exklusiv-alternativer Fall zu
`kind`, sondern eine zusätzliche Eigenschaft. Ein viertes `kind`-Enum-Mitglied würde diese
Ko-Existenz nicht abbilden können, ohne eine (willkürliche) Priorisierungsregel bereits im Kern-
Datenmodell festzuschreiben. Stattdessen liegt die Priorisierung dort, wo sie hingehört: im
Frontend, beim Bilden der UI-Filter-Kategorie (`is_stop_change` hat dort Vorrang vor `kind`, damit
eine bauarbeitenbedingte Haltestellenverlegung dem Nutzer als „Haltestellenänderung" angezeigt
wird, nicht in der viel größeren „Bauarbeiten"-Menge untergeht).

### 2. Titel-Muster, bewusst eng gefasst

`classifyStopChange()` (`domain/stop-change-classifier.ts`) verlangt **sowohl** `/haltestelle/i`
**als auch** `/aufgelassen|verlegt/i` im Titel — nicht nur eines der beiden Wörter. Verifiziert
gegen die oben genannte Live-Abfrage: trifft exakt die 4 echten Haltestellenänderungen, trifft
**nicht** die „Kein Betrieb"-Titel. Ein loseres Muster (nur `/verlegt/`) hätte künftig unbeteiligte
Titel wie „Fahrplanwechsel verlegt auf nächste Woche" fälschlich erfasst — ohne weitere reale
Formulierungsvarianten in den Produktivdaten ist ein breiteres Muster nicht begründbar; eine
spätere Erweiterung (z. B. „gesperrt", „stillgelegt") sollte erst erfolgen, wenn echte Beispiele
dafür in den Daten auftauchen.

### 3. Gemeinsame `classifier_version`

`is_stop_change` bekommt keine eigene Versionsspalte. `CLASSIFIER_VERSION`
(`domain/kind-classifier.ts`) wird von 1 auf 2 gebumpt und deckt ab sofort die gesamte
Import-Zeit-Klassifikation ab (`kind` **und** `is_stop_change`), nicht nur `kind` — beide werden
im selben Normalisierungsschritt (`normalizer.ts`/`legacy-migration/map-disruption.ts`) aus
demselben Titel berechnet. Eine zweite Versionsspalte nur für ein einzelnes Boolean-Feld wäre
unnötige Komplexität (vgl. ADR-0003s Ablehnung einer materialisierten Zwischenschicht aus
ähnlichem Grund).

## Konsequenzen

- Additiv: neue Spalte `disruptions.is_stop_change boolean NOT NULL DEFAULT false`
  (Migration `20260823170000_disruption_stop_change_flag.ts`), neues Response-Feld
  `is_stop_change` auf `GET /v1/disruptions`/`GET /v1/disruptions/{id}` — keine bestehenden
  Felder ändern sich.
- Bereits importierte, seither inhaltlich unveränderte Störungen werden **nicht** rückwirkend
  reklassifiziert (Migration setzt nur den Spalten-Default) — derselbe bewusste Kompromiss wie
  bei jedem `kind`-Klassifikator-Update (ADR-0003: „können als veraltet identifiziert und über
  einen künftigen CLI-Job selektiv reklassifiziert werden"). Kein Backfill-Job war Teil dieser
  Aufgabe; bei Bedarf eine eigene, künftige Aufgabe.
- Offene Frage für eine mögliche spätere Aufgabe: ob das Titel-Muster erweitert werden soll,
  sobald weitere reale Formulierungsvarianten beobachtet werden — bewusst nicht vorab geraten
  (siehe Entscheidung 2).

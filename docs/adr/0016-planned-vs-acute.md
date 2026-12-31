# ADR-0016: „Geplant" als abgeleiteter Anzeigezustand, nicht als gespeichertes Feld — plus eine Musterweiterung von ADR-0014

- **Status**: Accepted
- **Datum**: 2026-08-30

## Kontext

Rückmeldung zum Frontend: Ankündigungen wie „13A: Veranstaltung ab
25.09.2026", „18, 77A, 78A, 80A: Änderungen im Liniennetz ab Herbst 2028" oder „D, 1, 2, 46,
49, 71, N25, N38, N46, N60, N66: Umbenennung einer Haltestelle" erschienen unter „Akut",
obwohl sie weder aktuell wirksam noch akut sind — sie betreffen die Zukunft oder sind reine
Informationsmeldungen.

Zwei fachlich getrennte Probleme stecken darin:

1. Es fehlt eine Einordnung „das betrifft mich noch nicht" für Meldungen mit einem
   Startzeitpunkt in der Zukunft oder aus dem reinen Info-Feed.
2. „Umbenennung einer Haltestelle" ist eine echte Haltestellenänderung im Sinne von
   ADR-0014, wird aber von `classifyStopChange()` nicht erkannt — das Titel-Muster verlangt
   „aufgelassen"/"verlegt", nicht "umbenannt". ADR-0014 §2 hat diese Erweiterung explizit
   offengelassen: „eine spätere Erweiterung sollte erst erfolgen, wenn echte Beispiele dafür
   in den Daten auftauchen" — genau das ist jetzt der Fall.

## Entscheidungen

### 1. „Geplant" wird im Frontend abgeleitet, nicht als Spalte gespeichert

Anders als `kind` (ADR-0003) und `is_stop_change` (ADR-0014) bekommt „geplant" **keine**
Spalte, keine Migration und kein neues API-Feld. Grund: die Regel ist teilweise
zeitrelativ (`start_time > jetzt`) und ändert sich damit ohne jeden Import, stündlich —
eine gespeicherte Spalte wäre ab der ersten Minute nach dem Import veraltet. ADR-0003
tauscht bei `kind` bewusst Reaktionsgeschwindigkeit gegen Vorhersagbarkeit; genau dieser
Trade-off passt hier nicht, weil sich der Zustand nicht durch einen erneuten Import ändert,
sondern durch reines Verstreichen von Zeit.

Die Regel: `start_time in der Zukunft` **ODER** `is_news`. Beide Eingangsgrößen sind
bereits Teil der öffentlichen API (`start_time`, `is_news`), berechnet wird ausschließlich
im Frontend, an einer einzigen Stelle (`oeffi`s `$lib/noticeTypes.ts`), mit derselben
Priorität-unter-den-übrigen-Typen-Logik wie schon `is_stop_change` (ADR-0014 §1): eine
Bauarbeit bleibt „Bauarbeiten", auch wenn sie erst in der Zukunft beginnt — „geplant"
beschreibt den zeitlich-kommunikativen Status, nicht den fachlichen Typ, und hat deshalb die
niedrigste Vorrangstufe aller fünf Meldungsarten.

`is_news` als zweites Kriterium ist strukturell begründet, nicht heuristisch: `is_news`
kommt ausschließlich aus dem `newsList`-Feed (`mapNewsFeed`, Quelle `wl_news`), der nur zwei
Fälle kennt — Aufzüge (Kategorie -1, fällt unter `kind:'elevator'`, hat also ohnehin
Vorrang) und echte News (Kategorie 13296). Eine akute Echtzeit-Störung kommt aus dem
getrennten `trafficInfoList`-Feed (Quelle `wl_traffic`) und kann `is_news` gar nicht tragen.
Schon im Vorgängersystem galt, dass langlaufende Ereignisse „redundant auch
über den News-Feed kommen" — was wirklich akut ist, bleibt im Traffic-Feed vorhanden und
behält dort seine Einordnung; der News-Feed liefert für dasselbe Ereignis keine zweite,
konkurrierende „akut"-Klassifikation.

`start_time IS NULL` bleibt bewusst „Akut": eine Meldung ohne bekannten Beginn ist eher
etwas Laufendes mit unklarem Start als eine Ankündigung. Nur ein _bekannter_, in der Zukunft
liegender Beginn zählt.

### 2. `classifyStopChange`s Aktionsmuster um „umbenannt"/"Umbenennung" erweitert

`STOP_CHANGE_ACTION_PATTERN` wird von `/aufgelassen|verlegt/i` auf
`/aufgelassen|verlegt|umbenannt|umbenennung/i` erweitert — weiterhin nur zusammen mit dem
Wort „Haltestelle" im selben Titel (ADR-0014s Kern-Entscheidung bleibt unverändert: eng
gefasst, nur belegte Formulierungen, kein Raten auf Vorrat). Verifiziert gegen die
Titel aus der Meldung: „Umbenennung einer Haltestelle" trifft, „Umbenennung einer
Linie" (kein „Haltestelle") trifft weiterhin nicht.

`CLASSIFIER_VERSION` (`domain/kind-classifier.ts`) wird von 2 auf 3 gebumpt — derselbe
Mechanismus, den ADR-0003 für genau diesen Fall vorgesehen hat: „können als veraltet
identifiziert und über einen künftigen CLI-Job selektiv reklassifiziert werden".

### 3. Der Reklassifizierungs-Job wird jetzt gebaut

ADR-0003 hat den Job beschrieben, aber bewusst zurückgestellt, bis „die erste
Regeländerung ansteht" — das ist jetzt der Fall. `pnpm db:reclassify-disruptions`
(`cli/reclassify-disruptions.ts`) wählt alle Zeilen mit `classifier_version <
CLASSIFIER_VERSION`, wendet `classifyDisruptionKind`/`classifyStopChange` erneut an (reiner
Planer in `domain/reclassification.ts`, identische Regelquelle wie Import und
Legacy-Migration) und setzt `kind`, `is_stop_change`, `classifier_version` — sonst nichts.

Bewusst **kein** Migrations-Skript: eine Migration würde die aktuellen Klassifikationsregeln
in einer Datei einfrieren, die nie wieder laufen darf, und ließe sich vor der Anwendung
nicht als Dry-Run prüfen. Ein CLI ist außerdem bei jeder künftigen Regeländerung
wiederverwendbar — dieselbe Abwägung, die schon zur `merge-duplicate-disruptions`-CLI
(ADR-0015) geführt hat, deren Struktur (Dry-Run per Default, `--force` zum Anwenden, per
Transaktions-Rollback statt zweitem Codepfad) hier 1:1 übernommen wird.

Bewusst **kein** `isDeletionSafe`-artiger Schutzmechanismus wie bei der
Duplikat-Zusammenführung: die Reklassifizierung löscht keine Zeile, im schlimmsten Fall
bekommt ein Batch ein falsches `kind`/`is_stop_change` — das ist durch eine künftige
Klassifikator-Korrektur reparierbar, kein Datenverlust-Risiko.

`content_hash`, `disruption_versions` und `last_changed_at` bleiben unangetastet:
`computeContentHash` enthält `kind`/`is_stop_change` nicht, eine Reklassifikation darf also
weder eine neue `DisruptionVersion` noch ein „Update"-Badge im Frontend erzeugen.

## Konsequenzen

- Additiv im Frontend: neue Meldungsart „Geplant" (`NoticeType`), keine Backend-Änderung an
  Schema oder öffentlichem Response-Vertrag nötig.
- Rückwirkende Korrektur bereits gespeicherter Fehlklassifikationen erfordert einen
  manuellen CLI-Lauf — kein
  automatischer Backfill, derselbe bewusste Kompromiss wie bei jedem
  Klassifikator-Update (ADR-0003, ADR-0014).
- Offene Frage für eine mögliche spätere Aufgabe, identisch zu ADR-0014 §2: ob das
  Titel-Muster weiter erweitert werden soll, sobald neue reale Formulierungsvarianten
  beobachtet werden.

## Alternativen

- **`is_planned` als gespeicherte Spalte**: verworfen — der zeitliche Teil der Regel wäre ab
  der ersten Minute nach dem Import veraltet, ohne einen periodischen Neuberechnungs-Job
  (den ADR-0003 für `kind` bewusst vermeidet).
- **„Geplant" und „Info" als zwei getrennte Meldungsarten**: verworfen (Entscheidung) — sechs statt fünf Filter-Pills würde dem Ziel widersprechen, die
  Startseite weniger überladen wirken zu lassen.
- **Reklassifizierung als Migration statt CLI**: verworfen aus denselben Gründen wie bei
  ADR-0015s Duplikat-Zusammenführung — nicht vorab prüfbar, friert Regeln in einer Datei
  ein, die nur einmal laufen darf.

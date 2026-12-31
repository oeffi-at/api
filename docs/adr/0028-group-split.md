# ADR-0028: Kill-Group — bereits gruppierte Störungen wieder trennen, wenn ihre Mitglieder auseinanderdriften

- **Status**: Accepted
- **Datum**: 2026-09-17

## Kontext

Meldung: "komischer Verlauf" auf einer konkreten Störung
(`25-fahrtbehinderung-fremder-verkehrsunfall-2026-08`) mit 6555
`updates`-Einträgen. Erste Vermutung (alternierender Text, zu enges
Dedup-Fenster) war falsch — es zeigte sich, dass
Stationen/Linien in den Verlaufstexten gar nicht zusammenpassen.

Verifiziert direkt am WL-Live-Feed
(`GET .../ogd_realtime/trafficInfoList?relatedLine=25`): die betroffene
Störung bündelt mehrere echte, eigenständige Feed-Einträge mit
unterschiedlichen `name`-Werten — u. a. `I20260909-0007` ("25, 26, 27:
Gleisbauarbeiten", ein aktuelles Bauprojekt) und mehrere `R<rbl>-125`-Einträge
mit eigenem, unterschiedlichem Text je Haltestelle (Karl-Waldbrunner-Platz,
Donaufelder Straße, ...). Die Update-Historie reicht bis 31.08. zurück, mit
Inhalten ("Fahrtbehinderung / Fremder Verkehrsunfall", "Schadhafter Zug",
"Rettungseinsatz"), die mit dem erst am 14.09. gestarteten Bauprojekt nichts
zu tun haben.

### Root Cause

Im Legacy-System galt: Gruppen
werden aufgelöst ("gekillt"), sobald die Hashes ihrer Mitglieder
divergieren (`merge_traffic_infos.php` Schritt 1, periodisches Re-Hashen
bereits persistierter Zeilen). `domain/grouping.ts`s Modul-Kommentar
bestätigt, dass der Rebuild diesen Schritt **bewusst nicht portiert hat**:
"There is deliberately no direct analog to that legacy step here" — die
ursprüngliche Annahme war, das kanonische Append-Only-`ExternalReference`-
Modell mache Nachkorrekturen überflüssig. ADR-0015 hat später bereits
gezeigt, dass diese Annahme für die **Gegenrichtung** (vorab getrennte,
tatsächlich zusammengehörige Zeilen) nicht trägt und den entsprechenden
Reparaturschritt reintroduziert. Diese ADR schließt die verbleibende
Lücke: Mitglieder, die **einmal korrekt gruppiert** wurden, aber deren
Inhalt sich seither auseinanderentwickelt hat, blieben bisher für immer
zusammen — jede eigene, unveränderte Wiederholung eines Mitglieds
versioniert die gemeinsame Zeile trotzdem erneut, weil `disruptions.
grouping_key`/`title`/`description` je nur den zuletzt geschriebenen Stand
eines beliebigen Mitglieds widerspiegeln ("last writer wins").

## Entscheidung

Der Kill-Group-Schritt wird reintroduziert, für das neue Modell adaptiert:

1. **Migration**: `external_references` bekommt eine neue Spalte
   `grouping_key text` — das von JEDEM Mitglied selbst zuletzt gesehene
   `computeGroupingKey`-Ergebnis, nicht nur der eine gemeinsame Wert auf der
   Störungszeile. Nötig, weil ein Vergleich gegen den gemeinsamen,
   "last writer wins"-Wert auf `disruptions.grouping_key` false positives
   für ein Mitglied erzeugen würde, dessen eigener Inhalt sich nie geändert
   hat, aber dessen letzter Schreiber ein anderes Mitglied war.
2. **Reine Erkennungsfunktion** `planGroupSplit`
   (`domain/group-split.ts`) — gleiche Cluster-Logik wie
   `planGrouping`/`planConsolidation` (gruppiere nach `grouping_key`), aber
   in die Gegenrichtung angewandt: "verdient diese bereits eine Gruppe noch,
   eine zu sein?" statt "sollten diese getrennten Zeilen eine werden?".
   Das älteste Mitglied (kleinstes `first_seen_at`, dieselbe "ältestes
   gewinnt"-Konvention wie ADR-0015) bleibt an der bestehenden Störung;
   jedes andere, abweichende Mitglied wird ausgegliedert.
3. **Wo es läuft**: `importDisruptionsBatch`s "known entries"-Schleife
   (disruptions-repository.ts) — bei jedem Tick, für jede Störung mit mehr
   als einem bekannten Mitglied. Mitglieder, deren frischer Inhalt im
   aktuellen Tick vorliegt UND laut `planGroupSplit` abweichen, werden
   nach ihrem eigenen `grouping_key` neu geclustert (zwei abweichende
   Mitglieder, die weiterhin _miteinander_ übereinstimmen, landen
   gemeinsam in einer neuen Störung, nicht je einzeln) und über den
   bestehenden `upsertDisruptionContent(trx, null, ...)`-Erzeugungspfad
   (identisch zum "neue Gruppe"-Pfad) in eine frische Störung ausgegliedert
   — eigener Slug, eigene, ab dem Split-Zeitpunkt neu beginnende
   Versionshistorie. Die bisherige gemeinsame Historie der alten Zeile
   bleibt unverändert stehen, keine rückwirkende Umschreibung. **Kein
   Redirect nötig** (im Unterschied zu ADR-0015): die alte URL ändert nicht
   ihre Bedeutung, sie wächst nur nicht mehr mit fremdem Inhalt weiter.
4. **Kein Backlog-CLI, bewusst** (Unterschied zu ADR-0015s
   `db:merge-duplicate-disruptions`): jenes CLI war nötig, weil
   `planGrouping` bereits persistierte Zeilen strukturell nie wieder sieht
   — ein Einmal-Reparaturlauf war die einzige Möglichkeit, den
   Alt-Bestand zu bereinigen. Der Kill-Group-Schritt hier läuft dagegen bei
   **jedem** Tick, für **jedes** bekannte Mitglied — die konkret gemeldete
   Störung repariert sich damit von selbst, sobald ihre aktuell noch aktiv
   berichtenden Mitglieder (bestätigt: das Bauprojekt läuft live weiter)
   den nächsten regulären Import durchlaufen. Ein zusätzliches CLI könnte
   nichts tun, was der nächste ohnehin laufende Tick nicht bereits selbst
   erledigt. Ein Mitglied, das den Feed bereits verlassen hat, bevor es je
   wieder importiert wurde, bleibt entsprechend unrepariert an seiner alten
   Gruppe — dieselbe bewusste Grenze wie ADR-0024s "keine rückwirkende
   Bereinigung ohne gesonderten Auftrag".
5. **Abgrenzung zu ADR-0024**: bleibt unberührt und weiterhin offen. Diese
   ADR behebt ausschließlich den Fall "mehrere `external_id`s, einmal
   korrekt gruppiert, seither auseinandergedriftet". ADR-0024s Fall
   ("eine einzelne `external_id` wird von Wiener Linien für ein späteres,
   unabhängiges Ereignis wiederverwendet, ohne je ein zweites
   Gruppenmitglied gehabt zu haben") bleibt strukturell davon getrennt und
   erfordert weiterhin eine eigene, noch ausstehende Entscheidung zwischen
   den dort skizzierten Optionen A/B/C.

## Konsequenzen

- Ein Mitglied, das inhaltlich von seiner Gruppe abweicht, bekommt ab dem
  nächsten Import, in dem es selbst mit frischem Inhalt auftaucht, eine
  eigene Störung — die alte Zeile wächst ab diesem Zeitpunkt nicht mehr mit
  fremdem Inhalt weiter.
- Kein rückwirkendes Umschreiben bereits bestehender Versionshistorien.
- Eine zusätzliche, gebatchte Abfrage über `external_references` pro
  Import-Tick (nur für Störungen mit bekannten Mitgliedern in diesem Tick)
  — vernachlässigbar gegenüber dem Feed-Abruf selbst, exakt dieselbe
  Kostenabwägung wie ADR-0015 für die eigene Zusatzabfrage trifft.
- `domain/grouping.ts`s Modul-Kommentar wird um einen Verweis auf diese ADR
  ergänzt, damit die dort dokumentierte Gegenentscheidung nicht weiter als
  aktuell gelesen wird.

## Nachtrag (2026-09-27): Key-Versionen — siehe ADR-0037

Grouping-Keys tragen jetzt ein Versionspräfix (`v2:`, normalisiert). Kill-Group vergleicht nur Keys derselben Version: Mitglieder mit Legacy-Key werden nicht mit v2-Keys verglichen, aber auch nicht wie „unbekannt" behandelt.

Einen Ursachenwechsel am Slot fängt jetzt schon die Identitätsprüfung ab, vor Kill-Group. Kill-Group trennt damit nur noch Mitglieder, deren Text sich bei gleicher Ursache auseinanderentwickelt.

# ADR-0030: Umgang mit dauerhaft aus der Quelle entfernten Haltestellen

- **Status**: Proposed
- **Datum**: 2026-09-18

## Kontext

Frage: Wie soll sich das System verhalten, wenn eine Haltestelle nachträglich aus der
statischen Quell-CSV/API des Anbieters verschwindet (Beispiel: „Parlament")? Wichtiger Befund
vorab: **die eigentliche Löschmechanik existiert bereits und ist robust** — diese ADR ist keine
Fehlerbehebung, sondern eine Politik-Entscheidung zu den Folgefragen, die diese Mechanik offen
lässt.

Trotz ähnlichen Namens behandelt ADR-0014 (`is_stop_change`) etwas komplett anderes: reine
Text-Klassifikation von Störungstiteln, die „Haltestelle … aufgelassen/verlegt" erwähnen — nicht
die `stops`-Tabelle oder den statischen Import.

Der tatsächliche Ablauf (ADR-0011 samt Nachtrag 1–4, `stop-reconciliation.ts`,
`deletion-guard.ts`): jeder Import gleicht die aktiven `stops`-Zeilen gegen den eingehenden
WFS-Batch ab (`planStopReconciliation`, vierstufig: exakt/Koordinate/externe-ID/neu). Eine Zeile,
die zu keinem eingehenden Eintrag mehr passt, landet in `plan.missingRowIds`. Der
Deletion-Guard (Ratio-Schutz gegen kaputte Feeds, Default: bei ≤5 aktiven Zeilen immer sicher,
sonst Abbruch bei >50 % Löschanteil) schützt vor Massenlöschung durch einen unvollständigen Feed.
Ist die Löschung sicher: `markStopsDeleted` — ein reiner **Soft-Delete** (`stops.deleted = true`),
kein Hard-Delete irgendwo in dieser Pipeline. `GET /v1/map` filtert `deleted = false`, eine
entfernte Haltestelle verschwindet also einfach von der Karte. Eine Haltestelle wie „Parlament"
würde heute bereits sicher und ohne Absturz aus dem System verschwinden — „Parlament" ist ein rein
illustratives Beispiel, kein dokumentierter Realfall.

Die tatsächliche Lücke liegt in den Folgefragen, die diese bestehende Mechanik nicht beantwortet:

1. **Kein Audit-Trail pro Haltestelle** — nur aggregierte `import_runs`-Zähler
   (`recordsSkipped`/`terminated`), kein Log, welche konkrete Haltestelle wann retired wurde.
2. **Keine Aufbewahrungs-/Purge-Policy** — soft-deleted Zeilen bleiben für immer in der DB; das
   wurde nie explizit entschieden.
3. **Keine Korrelation zwischen den drei parallelen Identitätssystemen** (`stops.external_id`
   (WFS `OBJECTID`), `monitor_stations.id`/`monitor_platforms.id` (Wiener Linien `HALTESTELLEN_ID`
   /RBL)) — ADR-0013 dokumentiert diese Trennung bereits bewusst, aber nicht, was bei einer realen
   Schließung passiert, die eines oder beide Systeme betrifft.
4. **Zukunftsrisiko**: `disruption_impacts.precision = 'stop'` ist laut ADR-0011 „Nicht-Ziel" noch
   nicht aktiviert (der Wiener-Linien-Import übergibt aktuell immer eine leere `stops`-Liste an
   `deriveLocationPrecision`). Sobald das aktiviert wird, muss geklärt sein, wie sich eine retired
   Haltestelle auf bereits verknüpfte `disruption_impacts` auswirkt.

## Entscheidung

Vorschlag zur Bestätigung, insbesondere Punkt (c):

**(a) Leichter Audit-Trail.** Neue schlanke Tabelle `stop_retirement_events`
(`stop_id`, `external_id`, `name`, `retired_at`, `import_run_id`), befüllt direkt neben dem
bestehenden `markStopsDeleted`-Aufruf. Begründung für eine eigene Tabelle statt einer Log-Zeile:
`disruption_versions` ist im Projekt bereits das etablierte Muster „Historie getrennt vom
Live-Zustand" — dieselbe Konvention wird hier fortgeführt.

**(b) Keine automatische Purge.** Soft-deleted Zeilen bleiben unbegrenzt erhalten, konsistent mit
dem Projektprinzip, keine Störungs-/Datenhistorie automatisch zu löschen. Eine Purge wäre nur ein
expliziter, separat beauftragter Wartungsvorgang, falls jemals nötig.

**(c) Keine automatische Fuzzy-Korrelation** zwischen `stops` und `monitor_stations`, konsistent
mit der bereits in ADR-0013 getroffenen Entscheidung, keine Fuzzy-Matches per Name/Koordinate zu
bauen. Die Fragmentierung bleibt bewusst dokumentiert statt stillschweigend in Kauf genommen.
Optional: eine manuell kuratierte Mapping-Tabelle, aber nur falls ausdrücklich
gewünscht — das Legacy-Pendant `wl_platform_keep` ist selbst in
seinem Zweck ungeklärt und sollte nicht unreflektiert als Vorbild übernommen werden.

**(d) Vormerkung für `disruption_impacts.precision = 'stop'`.** Sobald aktiviert, muss die
Verknüpfung auf `deleted = false`-Haltestellen filtern bzw. darf eine retired Haltestelle keinen
aktiven Impact-Datensatz mehr referenzieren. Als Anforderung an die noch ausstehende
ADR-0011-Folgearbeit festgehalten — kein Code jetzt, da die Funktion selbst noch nicht aktiv ist.

## Konsequenzen

(a) ist der einzige Punkt mit echtem Implementierungsaufwand: eine neue Migration plus ein
Schreibaufruf in `src/modules/stops/stops-repository.ts`/`run-static-data-import.ts` genau dort,
wo `markStopsDeleted` bereits aufgerufen wird, und ein Integrationstest, der einen
Stop-Removal-Tick fährt und die erwartete Zeile in der neuen Tabelle prüft. (b)–(d) sind reine
Dokumentations-/Politikentscheidungen ohne Code-Änderung zum jetzigen Zeitpunkt.

## Alternativen

- **Automatische Korrelation per Name/Koordinate** zwischen `stops` und `monitor_stations`:
  verworfen, widerspricht der bereits in ADR-0013 getroffenen Entscheidung.
- **Zeitbasierte automatische Purge** soft-deleted Zeilen: verworfen, kein erkennbarer Bedarf,
  Speicherkosten minimal, widerspricht dem Projektprinzip „keine Historie ohne expliziten Auftrag
  löschen".

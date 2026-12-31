# ADR-0052: Rohe Feed-Meldung je Version speichern

- Status: Proposed (Speichern beschlossen am 2026-12-04, Aufbewahrungsfrist offen)
- Datum: 2026-12-05

## Kontext

Eine Version (`disruption_versions`) hält Titel, Text, Zeiten und Status, so wie der Import sie aus dem Feed abgeleitet hat. Was die Wiener Linien tatsächlich geschickt haben, ist danach nicht mehr nachvollziehbar: Priorität, Besitzer, `relatedStops`, Attribute und die Rohfassung der Zeiten. Bei der Einzelanalyse des 6-Monats-Exports (2026-12-04) fehlte genau das, etwa bei Meldungen mit Ende vor Beginn, leerem Text oder Testmeldungen (V5). Neue Regeln für Zusammenführung und Klassifikation lassen sich ohne die Rohdaten nur an Nachbauten prüfen.

## Entscheidung

1. Neue Spalte `disruption_versions.raw` (`jsonb`, nullable, Migration `20261205140000`). Jede **neue Version** aus dem Import speichert das unveränderte Feed-Objekt, aus dem sie entstand:
   - bei den Wiener Linien das `trafficInfo` bzw. das `poi` der newsList,
   - bei den ÖBB das RSS-`item`.
     Bei einer zusammengelegten Störung (mehrere Anzeiger-Slots) ist das der Anker-Eintrag, dessen Titel und Text die Version trägt.
2. Eine neue Version entsteht wie bisher nur, wenn sich der Inhalt ändert. Ein unveränderter Import speichert nichts.
3. Ältere Versionen, Reparaturen und Abspaltungen (ADR-0029, ADR-0037) haben `raw = null`.
4. `raw` steht **nie in der öffentlichen API**. Lesen ist der Wartung vorbehalten (direkt in der Datenbank).
5. Aufbewahrung: 365 Tage ab `valid_from`. `prune-raw-versions` (Dry-Run mit Anzahl und Speicher, `--force` löscht, `--days` ändert die Frist) leert `raw`, die Version selbst bleibt. Gedacht ist ein Lauf etwa einmal im Monat.

## Speicherbedarf

Messen lässt er sich mit:

```sql
SELECT count(*) AS versionen,
       pg_size_pretty(sum(pg_column_size(raw))) AS speicher
FROM disruption_versions
WHERE raw IS NOT NULL;
```

Schätzung: Ein `trafficInfo` ist 1–3 KB, jsonb komprimiert größere Werte. Bei einigen hundert neuen Versionen am Tag ergibt das grob 0,5–1 MB am Tag und 200–350 MB im Jahr.

## Folgen

- Neue Versionen werden etwas größer. Die Spalte ist nullable, die Migration schreibt keine Zeile um.
- Diagnose und neue Regeln können auf echte Feed-Objekte zurückgreifen, zunächst für ein Jahr rückwirkend.
- Die Rohdaten enthalten nur, was die Wiener Linien und die ÖBB öffentlich ausliefern, keine personenbezogenen Daten.

## Verworfen

- **Alle Slots einer zusammengelegten Störung speichern:** vervielfacht den Speicher (bis 75 Slots bei einer Aktion), ohne für die Version mehr zu erklären als der Anker.
- **Rohdaten je Importlauf statt je Version:** jeder Lauf alle 5 Minuten wäre ein Vielfaches an Daten mit fast nur Wiederholungen.

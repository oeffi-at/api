# ADR-0003: `kind` als gespeichertes Feld statt Pro-Anfrage-Berechnung

- **Status**: Accepted (bestätigt durch Phase-2-Umsetzung)
- **Datum**: 2026-08-16

## Kontext

Legacy klassifiziert jede Störung über `libs/Classification/DisruptionKindClassifier.php` — eine reine, statische, fixture-getestete Funktion `classify(categoryId, title, resumeTime): 'disruption'|'construction'|'elevator'`. Diese Klassifikation wird heute **bei jedem Lesevorgang neu ausgewertet**, nicht gespeichert. Der Rebuild-Plan verlangt, dass `kind` als Konzept im kanonischen Modell existiert und dass Provider/Betreiber über Felder/Filter unterscheidbar sind — analog sollte `kind` filterbar sein.

## Entscheidung

`kind` wird einmalig bei der Import-Normalisierung durch eine TypeScript-Portierung der `DisruptionKindClassifier`-Regeln berechnet und als Spalte auf der Disruption-Entität gespeichert, zusammen mit einer `classifier_version`-Ganzzahl.

Begründung:

1. Macht `kind` ohne Neuberechnung pro Anfrage filterbar/abfragbar in der öffentlichen `/v1/disruptions`-API (`?kind=elevator`).
2. Hält die Klassifikation deterministisch an einer einzigen Stelle (dem Normalisierungsschritt bei Import) statt sie potenziell in mehreren Controllern/Repositories abweichend neu abzuleiten.
3. `classifier_version` erlaubt es, eine künftige Regeländerung (z. B. neue Kategorie-IDs, geänderte Titel-Heuristik) zu erkennen und gezielt per CLI-Job zurückzudatieren/neu zu klassifizieren, statt alte Daten stillschweigend neu zu interpretieren, sobald sich die Klassifikationsfunktion ändert.

Die Regeln selbst werden 1:1 aus `DisruptionKindClassifier` portiert (vollständige Regelliste in `src/modules/disruptions/domain/kind-classifier.ts`), inklusive der getesteten Fallback-Garantie, dass unbekannte Kategorien nie fälschlich als `construction`/`elevator` klassifiziert werden.

## Konsequenzen

- Positiv: stabile, filterbare, auditierbare Klassifikation; explizite Wartbarkeitsverbesserung gegenüber Legacy.
- Negativ: eine Regeländerung erfordert einen expliziten Reklassifizierungs-Job statt automatisch bei jedem Read wirksam zu werden — dieser Trade-off wird als gewünscht bewertet (Vorhersagbarkeit über Reaktionsgeschwindigkeit).
- Der Reklassifizierungs-Job selbst ist nicht Gegenstand von Phase 0 und wird erst implementiert, wenn die erste Regeländerung ansteht.

## Alternativen

- **Pro Anfrage berechnen (wie Legacy)**: verworfen, da `kind` sonst nicht effizient als API-Filter angeboten werden kann und die Berechnung potenziell an mehreren Stellen dupliziert würde.
- **Materialisierte View/Cache statt Spalte**: verworfen als unnötige Komplexität für ein Feld, das sich nur bei einer expliziten Reklassifikation ändert.

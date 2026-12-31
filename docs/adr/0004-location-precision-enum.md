# ADR-0004: Kanonisches Standort-Präzisions-Enum

- **Status**: Accepted (bestätigt durch Phase-2-Umsetzung)
- **Datum**: 2026-08-16

## Kontext

Legacy (`DisruptionRepository::enrichWithLocations`) produziert heute nur drei Präzisionsstufen: `station` (mehrere Plattformen → mehrere distinkte Stationszuordnungen), `line` (nur Linie bekannt, keine erfundenen Koordinaten), `none` (weder Station noch Linie bekannt). Der Frontend-TypeScript-Typ `LocationPrecision` definiert dagegen bereits fünf Werte: `coordinates | station | line | area | unknown` — zwei davon (`coordinates`, `area`) werden vom Backend nie tatsächlich geliefert.

Diese Diskrepanz muss für das kanonische Modell aufgelöst werden, ohne Fähigkeiten vorzutäuschen, die kein heutiger Provider besitzt.

## Entscheidung

Kanonisches Enum: `stop | line | coordinates | area | unknown`.

(Umbenennung von Legacys `station` → `stop` und `none` → `unknown`, zur Konsistenz mit der im kanonischen Modell verwendeten Stop-Entität und der bereits im Frontend etablierten `unknown`-Benennung.)

Es wird explizit dokumentiert:

- Nur `stop`, `line` und `unknown` sind **heute** von irgendeinem Provider tatsächlich produzierbar.
- `coordinates` und `area` sind **für künftige Provider reserviert** — etwa einen Provider, der rohe Geometrie liefert, ohne dass eine auflösbare Haltestelle existiert (`coordinates`), oder gebietsbezogene Auswirkungen wie eine ÖBB-Bundesland-Ebene (`area`).

Die von `DisruptionLocationsTest` dokumentierte Garantie — nie Koordinaten erfinden, wenn nur eine Linie oder gar nichts bekannt ist — wird als verbindliche Invariante des kanonischen Modells übernommen und muss in Phase 2 durch einen äquivalenten Test abgesichert werden.

## Konsequenzen

- Positiv: das kanonische Modell ist vorwärtskompatibel zu künftigen, präziseren Providern, ohne heute falsche Präzisionsangaben zu erzeugen.
- Negativ: die API muss dokumentieren, dass `coordinates`/`area` aktuell nie auftreten — Client-Code darf sich nicht darauf verlassen, bis ein Provider sie tatsächlich liefert.
- Offene Frage: ob ÖBBs Bundesland-Zustandsliste (`oebb_disruption_state`) sinnvoll auf `area`-Präzision abgebildet werden kann, oder eher im `provider_meta`-Escape-Hatch ([ADR-0005](./0005-unified-disruptions-endpoint.md)) landet — wird in Phase 2 (ÖBB-Adapter) entschieden, nicht hier.

## Alternativen

- **Legacys drei Werte unverändert übernehmen** (`station|line|none`): verworfen, da dies die im Frontend-Typ bereits vorgesehene Erweiterbarkeit ignorieren würde und eine spätere Enum-Erweiterung ein Breaking Change für bereits ausgelieferte API-Clients wäre.
- **Fünf Werte sofort voll unterstützen** (inkl. Backend-seitiger Erzeugung von `coordinates`/`area`): verworfen für Phase 0/1/2 — kein heutiger Provider liefert die dafür nötigen Daten; würde gegen die Nie-Erfinden-Garantie verstoßen.

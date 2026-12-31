# ADR-0043: Störungsstatistik — `GET /v1/disruptions/stats`

- **Status**: Accepted
- **Datum**: 2026-11-03
- **Bezug**: [ADR-0003](./0003-disruption-kind-as-stored-field.md), [ADR-0005](./0005-unified-disruptions-endpoint.md), [ADR-0014](./0014-stop-change-classification.md), [ADR-0016](./0016-planned-vs-acute.md), [ADR-0020](./0020-strict-query-parameter-validation.md), [ADR-0021](./0021-optionaler-redis-cache.md), [ADR-0023](./0023-monitor-station-disruption-correlation.md), [ADR-0027](./0027-public-disruption-location-scope.md)

## Kontext

Das Frontend soll eine Seite mit Störungsstatistiken bekommen, filterbar nach Linie(n), Haltestelle und Typ. Die API bietet bisher nur die paginierte Liste `GET /v1/disruptions` mit höchstens 100 Einträgen pro Seite. Ein Aggregieren im Client über rund 450.000 historische Störungen ist weder vollständig noch performant. Außerdem gibt es dort keinen Haltestellen-Filter. Einen Haltestellenbezug haben Störungen nur über die Wiener-Linien-Rohdaten `provider_meta.relatedStops`, und die dürfen kein öffentlicher Filter werden (ADR-0005).

## Entscheidung

1. **Eigener Endpunkt `GET /v1/disruptions/stats`** im Envelope `{ data, meta }`, ohne Paginierung. Er liefert:
   - `total`: Gesamtzahl;
   - `by_type`: alle fünf Typen in fester Reihenfolge, auch mit 0;
   - `timeline`: lückenlose Zeit-Buckets;
   - `top_lines`: die meistbetroffenen Linien im öffentlichen `Line`-Schema.

   Der Vertrag ist additiv; Liste und Detail bleiben unverändert.

2. **Zählsemantik**:
   - Eine Störung zählt, wenn ihr Beginn `coalesce(start_time, first_seen_at)` im Fenster `[from, to)` liegt.
   - Aktive und beendete (`deleted`) Störungen zählen gleich.
   - Default-Fenster: die letzten 90 Tage, `to` auf die Minute abgerundet. Höchstens 1098 Tage.
   - Ausgeblendete Provider (`OEBB_ENABLED`) zählen nicht.
3. **Typ = Anzeigetyp des Frontends** (`acute`, `construction`, `elevator`, `stop_change`, `planned`). Die Ableitung erfolgt im SQL und entspricht 1:1 `noticeType()` in `oeffi/src/lib/noticeTypes.ts`. Priorität:
   1. `is_stop_change`
   2. `kind = construction`
   3. `kind = elevator`
   4. `is_news` oder `start_time` nach dem Abfragezeitpunkt (`planned`)
   5. sonst `acute`

   Der kanonische `kind` (ADR-0003) bleibt unverändert. Der Typ ist eine abgeleitete Sicht und wird nicht gespeichert (Begründung wie ADR-0016).

4. **`station_id`** ist die Abfahrtsmonitor-Station. Der Server löst sie auf, so wie `GET /v1/monitor/stations/{id}/disruptions` (ADR-0023). Gezählt wird eine Störung, wenn sie
   - eine RBL der Station nennt, **oder**
   - keine Haltestelle nennt und eine Linie der Station betrifft (Aufzüge ausgenommen).

   Das ist eine aufgelöste, providerneutrale Darstellung im Sinn von ADR-0027: RBLs und `provider_meta` werden nicht Teil des Vertrags. Beide Endpunkte teilen sich das Prädikat (`stationScopePredicate`) und die Auflösung (`resolveStationScope`).
   - Nur Wiener Linien liefert Haltestellenbezüge. `station_id` beschränkt deshalb auf diesen Provider; zusammen mit einem anderen `provider` ergibt es 400.

5. **Timeline in Wiener Ortszeit**:
   - Buckets `day`, `week` (ab Montag) oder `month`, gebildet mit `date_trunc` in `Europe/Vienna`.
   - Ausgegeben wird der Bucket-Beginn als UTC-Instant.
   - `interval=auto` wählt Tag bis 62 Tage, Woche bis 366 Tage, sonst Monat.
   - Erster und letzter Bucket können über das Fenster hinausreichen; gezählt wird nur innerhalb des Fensters.
6. **Top-Linien**:
   - Eine Störung zählt für jede betroffene Linie.
   - Mit `line_ids` werden nur diese Linien gerankt.
   - Sortierung absteigend nach Anzahl, bei Gleichstand nach Name.
7. **Index und Cache**:
   - Neuer Ausdrucks-Index `disruptions_begin_idx` auf `coalesce(start_time, first_seen_at)`. Bisher war keine Zeitspalte indiziert.
   - Antworten werden im Namespace `disruptions` gecacht (`stats:v1:…`), mit der Referenz-TTL (`CACHE_TTL_REFERENCE_SECONDS`). Der Schlüssel enthält das aufgelöste Fenster.

## Konsequenzen

- `planned` hängt vom Abfragezeitpunkt ab. Bei rein vergangenen Fenstern ist eine Störung nur noch über `is_news` „geplant“; eine damals angekündigte Bauarbeit zählt rückblickend als `construction`. Das entspricht der Anzeige im Frontend.
- Der Haltestellen-Filter wirkt nur auf Wiener-Linien-Daten und nur so genau wie `relatedStops` im Feed. Lücken im Feed, etwa Aufzugsmeldungen ohne RBL, fehlen in der Stationsstatistik.
- Eine gecachte Antwort kann bis zur Referenz-TTL alt sein. Importe zählen den Namespace `disruptions` hoch und invalidieren damit auch die Statistik.
- Die Statistik zählt Zeilen. Der Feed liefert netzweite Meldungen je Haltestelle als eigene Zeile, sie zählen dadurch vielfach (siehe [ADR-0045](./0045-june-2024-feed-incident.md), Konsequenzen).
- Die Frontend-Seite in `oeffi-at/web` folgt als eigener Auftrag.

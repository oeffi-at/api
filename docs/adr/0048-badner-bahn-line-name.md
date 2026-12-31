# ADR-0048: Badner Bahn — ein Linienname für alle WL-Feeds und Abfahrten über die WL-Linien-ID

- **Status**: Accepted
- **Datum**: 2026-11-25
- **Bezug**: [ADR-0013](./0013-monitor-stop-identity.md), [ADR-0025](./0025-monitor-line-route.md), [ADR-0033](./0033-wl-ogd-source-migration.md), [ADR-0038](./0038-line-route-variants.md)

## Kontext

Die Badner Bahn (Wiener Lokalbahnen, WL-`LineID` 399, Verkehrsmittel `ptTramWLB`) ist vollständig in den WL-OGD-Daten enthalten. Eine eigene Quelle (VOR/HAFAS, GTFS) ist nicht nötig. Geprüft am 2026-11-25:

- **Echtzeit-Monitor** `ogd_realtime/monitor?stopId=1717` (Flurschützstraße) und `1748` (Aßmayergasse): Linie `name: "WLB"`, `type: "ptTramWLB"`, `lineId: 399`, `realtimeSupported: true`, Abfahrten mit `timeReal`. Ziele „Baden Josefspl.“, „Wiener Neudorf“, „Wien Oper“.
- **`wienerlinien-ogd-linien.csv`**: `399;LB;204;1;ptTramWLB`. Die Linie heißt dort `LB`.
- **Störungs- und Newsfeed**: `relatedLines` nennt ebenfalls `LB` (siehe [ADR-0015](./0015-duplicate-consolidation.md)).
- **Produktion**: `monitor_platforms` führt `wl_line_id = 399` als `line_name = 'LB'` (75 Steige, 38 Stationen von Oper bis Baden Josefsplatz, 2 Patterns). In `lines` gibt es `LB` (id 718, ohne Mode) und `WLB` (id 27, Mode `badner_bahn`, ohne Steige).

Folgen:

1. `GET /v1/monitor/stations/{id}/departures` ordnete Abfahrten den Steigen nur über den Liniennamen zu. Steig `LB` und Abfahrt `WLB` passten nie zusammen, also wurde **jede Badner-Bahn-Abfahrt verworfen**.
2. `LB` passt nicht auf das Mode-Muster `^WLB$`. Die Linie hatte weder Mode noch Farbe, und Störungen und Linienverlauf lagen auf einer anderen `lines`-Zeile als der Eintrag mit Mode.

## Entscheidung

1. **Ein kanonischer Name `WLB`.** `src/providers/wiener-linien/line-name.ts` übersetzt `LB` an der Provider-Grenze zu `WLB`, für `linien.csv` (Abfahrtsmonitor-Verzeichnis), `relatedLines` in trafficInfoList und newsList und für `lines[].name` im Echtzeit-Monitor. `WLB` ist der Name, den der Echtzeit-Monitor zeigt, den das Mode-Muster erkennt und den die bestehende `lines`-Zeile mit Mode trägt. Die Aliastabelle enthält nur diesen einen belegten Fall; `SEV WLB` und andere Namen bleiben unverändert.
2. **Abfahrten zusätzlich über die WL-Linien-ID.** Eine Abfahrt gehört zu einem Steig, wenn `lines[].lineId` des Monitors gleich `monitor_platforms.wl_line_id` ist **oder** die Namen (ohne Groß-/Kleinschreibung) gleich sind (`departureBelongsToPlatform` in `api/v1/monitor.route.ts`). Die ID ist robuster gegen künftige Schreibweisen; der Name bleibt als zweites Kriterium, damit Steige ohne passende ID (Legacy-Zeilen, ein Feed ohne `lineId`) unverändert funktionieren.

Der öffentliche Vertrag ändert sich nicht: `wlLineId` ist nur intern, `openapi/openapi.json` bleibt gleich.

## Folgen

- **Keine Datenänderung von Hand.** Der Upsert-Schlüssel von `monitor_platforms` enthält `line_name` nicht. Der nächste `job:import:monitor-static` schreibt die 75 Steige auf `WLB` um. Danach listet `GET /v1/lines` die Linie `WLB` mit Mode `badner_bahn`, `LB` fällt aus der Liste (sie hat keine Steige mehr), und der Linienverlauf liegt unter `/v1/monitor/lines/WLB/route`.
- **Einmalige Drift-Meldung.** Die Drift-Prüfung aus ADR-0038 sieht beim ersten Import `LB` als entfernt und `WLB` als neu. Das ist erwartet und nur eine Meldung.
- **Abfahrten wirken sofort** nach dem Deploy, schon vor dem nächsten Monitor-Import, weil die Zuordnung über die ID greift.
- **Störungen.** Neue Meldungen hängen an `WLB`. Laufende Meldungen bekommen ihre Linienzuordnung beim nächsten Import neu (`replaceImpacts` je Lauf). Beendete Meldungen bleiben an `LB` (id 718); sie umzuhängen wäre ein eigenes Wartungs-CLI und ist nicht Teil dieser Entscheidung.
- **Frontend.** Der Fallback `classifyMonitorLineName` in `oeffi-at/web` kennt `BB`, aber weder `LB` noch `WLB`; Links auf `/linie/lb` sollten auf `/linie/wlb` zeigen. Das ist ein eigener Frontend-Auftrag.

## Alternativen

- **Mode-Muster auf `^(WLB|LB)$` erweitern.** Gibt `LB` einen Mode, lässt aber zwei Linien für dieselbe Bahn bestehen und repariert die Abfahrten nicht.
- **Nur über die ID zuordnen.** Behebt die Abfahrten, aber nicht Mode, Farbe und die doppelte Linie.
- **VOR/VAO-HAFAS oder VOR-GTFS anbinden.** Nicht nötig: Die WL-Daten decken die ganze Strecke einschließlich Echtzeit ab. Der frei erreichbare HAFAS-Endpunkt ist nur eine Demo; ein produktiver Zugang erfordert einen Antrag beim VOR.

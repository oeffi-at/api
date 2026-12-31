# ADR-0031: Knappe Kurz-Störungstexte und fehlende Linienzuordnung (category_id 3)

- **Status**: Accepted (Option A) / Option B verworfen durch [ADR-0044](./0044-stop-notice-events.md) (liefert die Linie des Steigs, nicht die betroffene)
- **Datum**: 2026-09-18

## Kontext

Ausgangsfall: `zuege-halten-gegenueber-2026-09` — Titel, Beschreibung und
`description_html` sind identisch und auf zwei Wörter reduziert („Züge halten" / „Gegenüber"),
und `impacts: []`, obwohl eine Station bekannt ist (`affected_stations: [{name: "Gersthof", ...}]`).
Live-Verifikation gegen den echten Wiener-Linien-Feed (`trafficInfoList`) klärt beide Aspekte
unterschiedlich.

**Text-Knappheit — kein Bug.** Der zugehörige Rohfeed-Eintrag (`R521-0`) liefert exakt diesen
kurzen Text in `title`/`description`; `providers/wiener-linien/mapping.ts` und `normalizer.ts`
geben ihn unverändert weiter. Es existieren keine weiteren Rohfelder, aus denen sich mehr Text
gewinnen ließe.

**`impacts: []` (fehlende Linie) — differenzierter Befund.** Der Rohfeed-Eintrag `R521-0` hat
**kein** `relatedLines`-Feld (nicht leer — komplett abwesend), nur `relatedStops: [521]`.
Stichprobe im Live-Feed: von 108 aktuellen `category_id: 3`-Einträgen („Störung Kurz") fehlt bei
19 das `relatedLines`-Feld strukturell — eine systematische Unterklasse kurzer, automatisierter
Bahnsteig-Meldungen, kein Einzelfall. `impacts: []` ist damit korrekt und keine Extraktionslücke
im eigenen Code: `relatedLineNames: info.relatedLines ?? []` gibt lückenlos weiter, was der Feed
liefert.

Die RBL `521`, die Wiener Linien liefert, ist allerdings bereits heute mit einer Linie
verknüpfbar: `monitor_platforms` (befüllt aus `wienerlinien-ogd-steige.csv`/`linien.csv`) führt
pro RBL bereits `line_name`/`wl_line_id`. Für RBL 521 konkret verifiziert: Richtung „R" (die auch
in `affected_stations[0].directions` steht) → Linie 9. Diese Information wird aktuell nirgends
gelesen — `findMonitorStationsByRbls` (`monitor-repository.ts`) selektiert nur
`rbl/station_id/name/direction`, nicht `line_name`, und nichts verbindet das zurück zu
`disruption_impacts`/`impacts`.

**Wichtiger Präzedenzfall gegen eine naive Lösung**: ADR-0023 hat genau diese Art von
RBL-→-Linie-Rückfluss in `disruption_impacts.precision = 'stop'` bereits einmal geprüft und
bewusst abgelehnt, um kein viertes paralleles Identitätssystem zu schaffen. Ein Fix hier berührt
also eine bereits getroffene Architekturentscheidung.

## Entscheidung

**(A) Serverseitiger Fallback-Text** für die Kürze: bekannte `affected_stations`-Information in
die Beschreibung einweben (z. B. „Züge halten\nGegenüber (Gersthof)"), ohne Annahmen über
zusätzliche, unbestätigte Feed-Felder. Unabhängig von der Linien-Frage umsetzbar — **bereits
umgesetzt** (`withTerseDescriptionEnrichment` in `src/api/v1/disruptions.route.ts`, rein
lesend/additiv bei der API-Antwort, keine Schema- oder Speicheränderung; ausgelöst nur, wenn
`description` byte-identisch mit `title` ist und mindestens eine Station aufgelöst wurde — siehe
`tests/integration/wiener-linien-import.integration.test.ts`).

**(B) Linie über `monitor_platforms.line_name`/`wl_line_id` nachliefern** — ausdrücklich nur als
separates, zusätzliches Feld (z. B. `inferred_lines` oder als Zusatzangabe innerhalb von
`affected_stations`), **nicht** als `disruption_impacts.precision = 'stop'`-Zeile, um den
ADR-0023-Präzedenzfall nicht zu unterlaufen. Erfordert eine ausdrückliche Entscheidung, da
ADR-0023 bewusst in die andere Richtung entschieden hat — noch nicht freigegeben.

**(C) Keine Änderung an der Linienzuordnung** — als bekannte, jetzt dokumentierte Feed-/
Architekturgrenze akzeptieren; nur Option A umsetzen.

## Konsequenzen

Option A ist risikoarm und unabhängig umsetzbar (rein additive Textanreicherung, keine
Schemaänderung). Option B erfordert eine bewusste Revision/Ergänzung zu ADR-0023 und sollte,
falls gewählt, als eigener, ausdrücklich benannter Entscheidungspunkt behandelt werden, nicht
stillschweigend nebenbei implementiert.

## Alternativen

- **Anreicherung aus zusätzlichen `WlAttributesRaw`-Feldern** (`location`/`station`/`towards`)
  analog zum Aufzugs-Muster (`mapElevatorAttributes`, category -1): verworfen als generelle
  Lösung für category 3 — die Live-Verifikation zeigt, dass der Feed für diese Unterklasse keine
  solchen Zusatzfelder führt; Option A verlässt sich stattdessen ausschließlich auf bereits
  vorhandene, verifizierte Daten (`affected_stations`).

# ADR-0027: Normalisierte Stationsbetroffenheit im öffentlichen `Disruption`-Modell

- **Status**: Accepted
- **Datum**: 2026-09-16

## Kontext

`Disruption.impacts[].precision` sagt nur, ob überhaupt eine Ortsangabe
vorliegt (`'stop'|'line'|'coordinates'|'area'|'unknown'`) — welche Station
konkret betroffen ist, war öffentlich nirgends abrufbar. Die dafür nötige
Rohinformation existiert längst: Wiener Linien' Störungsfeed liefert
`relatedStops` (RBL-Nummern), von ADR-0023 bereits live gegen
`monitor_platforms.rbl` verifiziert und für genau einen Verbraucher genutzt
— `GET /v1/monitor/stations/{id}/disruptions`, das eine Störungsliste auf
eine bereits bekannte Station einschränkt.

Der ursprüngliche Plan dieser Aufgabe war ein zweiter, linienseitenspezifischer
Endpoint (`GET /v1/monitor/lines/{line}/disruptions`). Verworfen: Stationsbetroffenheit
ist eine Eigenschaft der Störung selbst, nicht der Linienseite — Startseite,
Detailseite, Karte und Linienseite sollen sie alle gleichermaßen nutzen können.
Ein zweiter, nur für eine Ansicht gebauter Wahrheitsspeicher wäre unnötige
Duplikation derselben Auflösung.

ADR-0023 hatte einen neuen Query-Parameter auf `/v1/disruptions` (z. B.
`?rbl=...`) explizit verworfen — das hätte `provider_meta` faktisch doch zum
Bestandteil des öffentlichen, filterbaren Vertrags gemacht (ADR-0005). Diese
Aufgabe ist etwas anderes: kein neuer Filter, sondern ein zusätzliches,
bereits serverseitig aufgelöstes **Response-Feld**, das die WL-spezifische
RBL-Semantik nie nach außen trägt — der ADR-0005/ADR-0023-Grundsatz
("`provider_meta` wird nie Teil des öffentlichen Vertrags") gilt für die
_rohen_ Provider-Metadaten weiterhin uneingeschränkt; eine normalisierte,
provider-neutral gedachte Ortsdarstellung darf dagegen Teil des kanonischen
Modells werden — genau das, was ADR-0005 mit "fachlich Wesentliches gehört
ins Kernmodell, nicht in `provider_meta`" bereits vorgesehen hatte.

`disruption_impacts.precision='stop'` bleibt davon unberührt: ADR-0004
reserviert diesen Wert für eine künftige Auflösung über die kanonische,
provider-neutrale `stops`-Entität (Name, Koordinaten, PostGIS) — RBL-Rohwerte
dort einzumischen hätte laut ADR-0023 "ein viertes parallele Identitätssystem"
geschaffen, ohne das eigentliche Problem zu lösen. Diese Aufgabe fügt
stattdessen ein **separates, neues** Feldpaar hinzu und rührt `precision`
nicht an.

## Entscheidung

Zwei neue Top-Level-Felder auf `Disruption` (Geschwister von `impacts`, nicht
darin verschachtelt — eine Störung kennt eine Ortsauflösung insgesamt, nicht
pro Linien-Impact):

```jsonc
{
  "location_scope": "line" | "stations" | "unresolved",
  "affected_stations": [
    { "station_id": 123, "name": "Karlsplatz", "directions": ["H"] }
  ]
}
```

- **`"line"`**: der Feed nennt keine `relatedStops` — eine echte linienweite
  Meldung. `affected_stations` ist `[]`.
- **`"stations"`**: mindestens ein `relatedStops`-RBL löst auf eine aktuelle
  `monitor_platforms`-Zeile auf.
- **`"unresolved"`**: `relatedStops` sind vorhanden, aber keines löst
  gegen die aktuelle Static-Mapping-Datenbasis auf (Plattform entfernt,
  RBL veraltet). Wird bewusst **nicht** wie `"line"` behandelt — das wäre
  eine stillschweigende Falschaussage ("keine Ortsangabe bekannt", obwohl
  eine bekannt, aber gerade nicht auflösbar ist).

**Gruppierung**: pro `station_id` genau ein Eintrag, `directions` vereinigt
— aber eine Richtung nur, wenn sie über eine konkret aufgelöste Plattform/
RBL belegt ist. Eine Störung, die nur eine Plattform der Richtung `H`
nennt, markiert dieselbe Station nie automatisch auch in Richtung `R` als
betroffen (relevant z. B. für zwei getrennte Richtungs-Panels auf der
Linienseite).

**Nie erfunden**: `affected_stations` enthält ausschließlich Stationen, die
tatsächlich über eine `relatedStops`-RBL aufgelöst wurden. Zwei genannte,
nicht direkt benachbarte Stationen implizieren nie automatisch, dass alles
dazwischen ebenfalls betroffen ist — das wäre eine Heuristik über echte
Daten hinaus, die dieses Projekt durchgehend vermeidet.

**`station_id` ist `monitor_stations.id`** — laut ADR-0013 Wiener Linien'
eigene `HALTESTELLEN_ID`, eines von drei nicht korrelierten
Stop-Identitätssystemen in dieser Codebase (`stops.id` = WFS `OBJECTID`,
`monitor_platforms.id`/`rbl` = `STEIG_ID`/RBL). ADR-0023 hat bereits live
verifiziert, dass keine stabile Verknüpfung zwischen `stops` und der
RBL-Welt existiert. **Das wird hier bewusst nicht verschleiert**:
`monitor_stations.id` ist _nicht_ als künftige universelle, provider-neutrale
Stop-ID deklariert — nur als die sauberste heute verfügbare öffentliche
Referenz für Wiener-Linien-Daten. Ein künftiger zweiter Provider mit eigener
Ortslogik braucht entweder eine erweiterte `affected_stations`-Form oder
eine dokumentierte, echte Korrelation zu `stops` (offener ADR-0011-
Folgeauftrag) — nicht eine stillschweigende Umdeutung dieses Felds.

## Umsetzung — Read-Time, keine Migration

Folgt exakt dem ADR-0023-Präzedenzfall: keine neue Spalte auf
`disruption_impacts`, kein neuer Schreibpfad. Eine `"unresolved"`-
Klassifikation muss sich ohnehin am _aktuellen_ `monitor_platforms`-Stand
orientieren, nicht an einem zum Importzeitpunkt eingefrorenen Wert.

- `findMonitorStationsByRbls(db, rbls)` (`modules/monitor/monitor-repository.ts`)
  — Rückwärts-Lookup zur bestehenden `findMonitorStationWithPlatforms`: RBLs
  rein, `{rbl, stationId, name, direction}[]` raus. Eine gebatchte Abfrage
  für eine ganze Seite von Störungen, kein N+1.
- `DisruptionListItem.relatedStopRbls: number[]` (intern, `disruptions-
read-repository.ts`) — aus `provider_meta -> 'relatedStops'` (jsonb,
  nicht `->>`, damit der pg-Treiber direkt ein Zahlenarray liefert), nie
  Teil des öffentlichen Schemas.
- `classifyLocationScope(relatedStopRbls, resolved)`
  (`modules/disruptions/domain/location-scope.ts`) — reine, unit-getestete
  Funktion, keine DB-Abhängigkeit.
- Verknüpfung passiert auf **API-Layer-Ebene**, nicht modulübergreifend:
  `api/v1/disruptions.route.ts`s Handler (Liste + Detail) sammeln alle
  `relatedStopRbls` der aktuellen Ergebnisseite, rufen
  `findMonitorStationsByRbls` einmal gebatcht auf und klassifizieren dann
  pro Störung, vor `toPublicDisruption()`. `modules/disruptions` importiert
  damit weiterhin nicht von `modules/monitor` — dieselbe Kopplungsrichtung,
  die `monitor.route.ts` bereits andersherum nutzt (Import von
  `modules/disruptions`), nur diesmal von der Disruptions- statt der
  Monitor-Route aus.

**Bewusst nicht mitgemacht**: `GET /v1/monitor/stations/{id}/disruptions`
(`stationDisruptionsRoute`) bekommt in dieser Aufgabe kein
`location_scope` — sie kennt die betroffene Station bereits (das ist ihr
ganzer Zweck), und kein aktueller Verbraucher liest das Feld von diesem
Endpoint. `toPublicDisruption()`s neuer `location`-Parameter hat dafür
einen sicheren Default (`{locationScope:'line', affectedStations:[]}`),
sodass dieser Aufruf unverändert bleibt — eine spätere Erweiterung ist ein
kleiner, isolierter Folgeauftrag, keine Voraussetzung für diese Aufgabe.

## Konsequenzen

- Additiv: neue Response-Felder, kein Breaking Change für bestehende
  Clients.
- Startseite, Detailseite, Karte und Linienseite können `location_scope`/
  `affected_stations` alle aus `GET /v1/disruptions` lesen, ohne eigene
  RBL-Kenntnis — dieselbe Wahrheit wie der Abfahrtsmonitor, nicht dupliziert.
- Rohe RBLs und `provider_meta` verlassen den Server nie (Integrationstest
  prüft das explizit).

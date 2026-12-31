# ADR-0009: ÖBB-Adapter — Kategorie-IDs, Bundesland-Zustandsliste, Klassifikator-Wiederverwendung

- **Status**: Accepted
- **Datum**: 2026-08-16

## Nachtrag (2026-08-17): Korrektur gegen einen echten Live-Abruf

Ein echter Live-Abruf von `unsereoebb.at` in einer späteren Aufgabe (Phase 5, Modul 3) deckte zwei konkrete Fehler in der ursprünglichen, rein aus dem Legacy-Code abgeleiteten Portierung auf:

1. **`<guid isPermaLink="true">...</guid>`** trägt im echten Feed ein Attribut — `fast-xml-parser` liefert dafür `{'#text': ..., '@_isPermaLink': ...}`, keinen bloßen String. `mapping.ts`s ursprüngliches `extractExternalId()` nahm einen bloßen String an und rief `.trim()` direkt darauf auf — das warf bei **jedem einzelnen Item** des echten Feeds eine Exception (`guid.trim is not a function`), wodurch der komplette Importlauf als `error` fehlgeschlagen wäre. Behoben durch eine generische `fieldText()`/`fieldDomain()`-Hilfsfunktion, die dasselbe "String oder attributiertes Objekt"-Muster einheitlich für `guid`, `link` und `category` behandelt.
2. **`<category domain="type">` liefert die deutschen Anzeige-Labels `"Baustelle"`/`"Störfall"`**, nicht die Feed-URL-Query-Parameter-Schlüssel `"baustelle"`/`"streckeninfo"`. Legacys `OEBB_CATEGORY_MAP` (und diese Portierung, erste Fassung) kannten nur Letztere — jedes reale `"Störfall"`-Item (ein tatsächlicher Vorfall, nicht nur eine geplante Baustelle) wäre stillschweigend übersprungen worden, in Legacy vermutlich ebenso. Behoben durch Ergänzung von `störfall` in `OEBB_CATEGORY_IDS` (→ `-3`, dieselbe Kategorie wie `streckeninfo`, die als defensiver Alias erhalten bleibt).

Beide Fehler wurden durch einen realen End-zu-Ende-Lauf (`pnpm job:import:oebb` gegen den echten Feed und eine echte PostgreSQL-Instanz) gefunden und verifiziert behoben — alle vier zum Zeitpunkt des Abrufs aktiven echten Einträge (drei `Baustelle`, ein `Störfall`) wurden danach korrekt importiert und klassifiziert. Siehe `mapping.ts`s Moduldoku und die aktualisierten Fixtures/Tests für Details. Kein Einfluss auf die ursprünglichen Entscheidungen dieses ADRs (Kategorie-IDs, `provider_meta`-Nutzung, Klassifikator-Wiederverwendung) — nur die Feld-Extraktion und die erkannten Kategorie-Textwerte waren betroffen.

## Kontext

Phase 5, Modul 1 des ursprünglichen Rebuild-Plans verlangt einen ÖBB-`DisruptionProvider`-Adapter für das öffentliche `unsereoebb.at`-Verkehrsmeldungen-RSS/XML-Feed (im Vorgängersystem bereits angebunden).

Das kanonische Modell (`disruptions.category_id`, NOT NULL FK auf `categories`) wurde in Phase 2 für Wiener Linien entworfen, deren Kategorien **dynamisch aus dem eigenen Feed** stammen (`trafficInfoCategories`/`poiCategories`, per Batch upgesertet). ÖBBs Feed liefert dagegen nur zwei feste String-Werte (`baustelle`, `streckeninfo`, aus `<category domain="type">`) — kein Äquivalent zu Wiener Linien-Kategorien mit Gruppen/Titeln. Zusätzlich liefert das Feed pro Eintrag eine Liste von Bundesländern (`<category domain="state">`), für die es im kanonischen Modell keine Spalte gibt — von [ADR-0005](./0005-unified-disruptions-endpoint.md) und [ADR-0004](./0004-location-precision-enum.md) ausdrücklich als offene Frage benannt ("wird beim tatsächlichen ÖBB-Adapter entschieden").

## Entscheidungen

### 1. Zwei fest vergebene, negative Kategorie-IDs statt Feed-getriebenem Upsert

`categories.id = -2` ("baustelle") und `-3` ("streckeninfo"), `group_id = NULL`, einmalig per Migration geseedet (`20260816160000_oebb_provider_seed.ts`) — **nicht** über `upsertCategories()` bei jedem Importlauf, weil ÖBBs Kategorien fix sind, nicht feed-getrieben. Der negative Bereich ist bewusst gewählt, außerhalb dessen, was Wiener Linien' eigener Feed für `categories.id` je liefert (siehe `kind-classifier.ts`s WL-Kategorie-Konstanten, alle ≥ -1) — dieselbe Konvention, die die Phase-2-Migration bereits für die synthetische, nicht-feed-getriebene `-1`-Kategorie ("aufzugsservice") etabliert hat. `group_id = NULL` ebenfalls konsistent mit diesem `-1`-Präzedenzfall.

### 2. Bundesland-Zustandsliste über `provider_meta`, nicht `precision='area'`

Löst die von ADR-0004/ADR-0005 offen gelassene Frage: **`provider_meta.states: string[]`**, nicht `disruption_impacts.precision='area'`.

Begründung: `area`-Präzision würde eine geometrie-gestützte Entität (Bundesland-Polygone, PostGIS) voraussetzen, die es heute nicht gibt — das ist explizit Scope von Phase 5, Modul 3 ("PostGIS und Karte"), einem eigenen Modul mit eigener Aufgabe/eigenem PR (Phase 5 des ursprünglichen Rebuild-Plans). Die einfache String-Liste jetzt in `provider_meta` zu tragen hält den ÖBB-Adapter sauber auf sein eigenes Modul beschränkt, ohne Kernschema-Änderungen — genau der in ADR-0005 vorgesehene Anwendungsfall (`provider_meta` wird dort wörtlich mit "ÖBBs Bundesland-Zustandsliste" als Beispiel eingeführt). Kann in Modul 3 durch eine echte `area`-Implementierung abgelöst werden, ohne dass das öffentliche API-Vertrag (`provider_meta` ist nie Teil des dokumentierten Schemas) bricht.

ÖBB-Einträge haben deshalb in Phase 5.1 **keine** `disruption_impacts`-Zeilen (keine Linien, kein `kind_meta`) — `impacts: []` in der API-Antwort ist der korrekte, erwartete Zustand (mirrors legacys `oebb_disruption`, die ebenfalls nie mit `line`/`traffic_info_line` verknüpft ist).

### 3. `kind`-Klassifikation über den bestehenden `kind-classifier.ts`, nicht dupliziert

`CONSTRUCTION_CATEGORY_IDS` um `-2` erweitert (`baustelle` → `construction`), analog zu legacys `OebbDisruptionRepository::cast()` (`category === 'baustelle' ? 'construction' : 'disruption'`). `-3` (`streckeninfo`) fällt bereits auf den bestehenden Default (`disruption`) zurück — keine Änderung nötig. Eine separate, ÖBB-eigene Klassifikationsfunktion wurde verworfen: `kind` ist ein kanonisches Modellkonzept (nicht providerspezifisch), und `-2`/`-3` kollidieren mit keiner bestehenden WL-Magic-Number, also ist die Erweiterung risikofrei und hält die Klassifikationslogik an einer Stelle.

### 4. `fast-xml-parser` als neue Abhängigkeit

Das ÖBB-Feed ist RSS/XML, nicht JSON — Node bietet keinen eingebauten XML-Parser. `fast-xml-parser` (keine eigenen Abhängigkeiten, aktiv gepflegt, `pnpm audit` meldet 0 Schwachstellen) parst das Feed in dieselbe generische "unknown"-Objektform, die `validateOebbFeed`/`mapOebbFeed` erwarten — analog zu `JSON.parse` für die Wiener-Linien-Feeds. `<item>`/`<category>` werden über die `isArray`-Option immer als Array erzwungen (sonst liefert die Bibliothek bei genau einem Vorkommen ein bloßes Objekt statt eines Arrays), damit die Mapping-Logik unabhängig von der Trefferzahl einheitlich bleibt.

### 5. Bestehende Orchestrierung (`disruptions-repository.ts`, `runWienerLinienImportJob`) unverändert wiederverwendet

`importDisruptionsBatch` ist bereits vollständig providerneutral (parametrisiert über `providerId`/`operatorId`/`categoryScope`) — keine Änderung nötig. `categoryScope: 'traffic'` ist für ÖBB korrekt, weil `NEWS_SCOPE_CATEGORY_IDS = [-1, 13296]` (Wiener-Linien-spezifisch) nie mit `-2`/`-3` kollidiert; die eigentliche Isolation läuft ohnehin über `provider_id = 'oebb'`. `runWienerLinienImportJob` (`jobs/run-wiener-linien-import.ts`) ist trotz ihres Namens bereits generische Orchestrierung (Provider/Validate/Map/ProviderId/OperatorSlug sind Parameter) und wird unverändert für `jobs/import-oebb.ts` wiederverwendet — eine Umbenennung wäre sauberer, wurde aber bewusst nicht vorgenommen, um diese Aufgabe strikt auf den ÖBB-Adapter beschränkt zu halten (Phasendisziplin des ursprünglichen Rebuild-Plans).

## Konsequenzen

- Positiv: keine Schemaänderung am kanonischen Modell nötig; ÖBB-Adapter ist vollständig additiv (neue Migration + neue `providers/oebb/*`-Dateien + ein neuer CLI-Job).
- Negativ: `provider_meta.states` ist nicht filterbar/dokumentierter API-Vertrag (ADR-0005-Policy) — ein Frontend, das nach Bundesland filtern will, braucht entweder Modul 3's `area`-Precision oder eine spätere, bewusste Erweiterung des Kernmodells.
- Offene Frage für Modul 3 (PostGIS und Karte): ob/wie `provider_meta.states` durch echte `area`-`disruption_impacts`-Zeilen abgelöst wird, sobald Bundesland-Geometrien verfügbar sind.

## Alternativen

- **`area`-Precision sofort mit einer Bundesland-Namensliste (ohne echte Geometrie) implementieren**: verworfen — ADR-0004 reserviert `area` ausdrücklich für Provider mit echten gebietsbezogenen Daten; eine Geometrie-lose "area" würde die Nie-Erfinden-Garantie aufweichen.
- **Eigener, ÖBB-spezifischer `kind`-Klassifikator statt Erweiterung von `kind-classifier.ts`**: verworfen als unnötige Duplizierung — `kind` ist explizit ein kanonisches, providerübergreifendes Konzept (siehe ADR-0003).
- **`runWienerLinienImportJob`/die Datei umbenennen, um die Provider-Neutralität im Namen sichtbar zu machen**: als sinnvoller, aber ungeplanter Refactor aus dieser Aufgabe ausgeklammert; kann als eigener, kleiner Folgeauftrag entschieden werden.

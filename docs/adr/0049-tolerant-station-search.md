# ADR-0049: Tolerante Haltestellensuche — Gemeinde, Umlaute, mehrere Wörter

- **Status**: Accepted
- **Datum**: 2026-11-26
- **Bezug**: [ADR-0013](./0013-monitor-stop-identity.md), [ADR-0048](./0048-badner-bahn-line-name.md)

## Kontext

`GET /v1/monitor/stations?q=` suchte bisher mit `name ILIKE '%q%'`. Die fünf Badner-Bahn-Haltestellen in Baden heißen in WL-OGD aber nur `Josefsplatz`, `Viadukt`, `Leesdorf`, `Melkergründe` und `Landesklinikum` (Gemeinde `Baden bei Wien`, geprüft in `wienerlinien-ogd-haltestellen.csv` am 2026-11-26). Die Suche nach „baden“ fand sie nicht. Ebenso scheiterten „schoenbrunn“ (statt „Schönbrunn“), „assmayergasse“ und „Baden Josefsplatz“.

## Entscheidung

`searchMonitorStations` (Logik in `src/modules/monitor/station-search.ts`):

1. **Gleiche Normalisierung auf beiden Seiten**, in TypeScript für die Anfrage und als SQL-Ausdruck für `name`/`municipality`: Kleinschreibung; ä/ö/ü→a/o/u, é/è→e, ß→ss; ae/oe/ue→a/o/u; alles außer a–z/0–9 wird ein Leerzeichen. Keine Postgres-Erweiterung (`unaccent`, `pg_trgm`) nötig.
2. **Wortweise**: Jedes Wort der Anfrage muss im Namen vorkommen **oder** der Anfang der Gemeinde sein („baden“ → `Baden bei Wien`).
3. **Die Gemeinde `Wien` allein ist kein Treffer.** Fast alle Haltestellen liegen in Wien. Liegt eine Haltestelle in `Wien`, muss mindestens ein Wort den Namen treffen („wien karlsplatz“ findet Karlsplatz). Andere Gemeinden treffen per Präfix, „wien“ findet also Namen wie „Wien Mitte“ und zusätzlich die Haltestellen in Wiener Neudorf.
4. **Reihenfolge**: Name beginnt mit der Anfrage, Name enthält sie, Rest (Gemeindetreffer); danach Name, id.

Der Vertrag bleibt gleich (Parameter und Antwort unverändert, nur die Beschreibung in `openapi/openapi.json`). Der Cache-Schlüssel heißt jetzt `search:v2:…` (nach dem Deploy keine alten Ergebnisse) und wird aus den normalisierten Wörtern gebildet, sodass „Schönbrunn“ und „schoenbrunn“ einen Eintrag teilen.

## Folgen

- Ein Scan über einige tausend Zeilen mit Funktionsausdruck pro Zeile; bei dieser Größe unkritisch, kein Index.
- Tippfehler-Toleranz (Ähnlichkeitssuche) ist bewusst nicht enthalten.
- Das Admin-CLI (`oeffi-cli`, `scope-lookup.ts`) sucht weiterhin mit `ILIKE`.

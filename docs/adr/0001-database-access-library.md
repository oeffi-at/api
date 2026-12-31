# ADR-0001: Datenbankzugriffsbibliothek — Kysely statt Drizzle

- **Status**: Accepted
- **Datum**: 2026-08-16

## Kontext

Der Rebuild-Plan verlangt, dass Kysely und Drizzle in Phase 0 anhand folgender Kriterien bewertet werden: TypeScript-Typsicherheit, Migrationen, PostgreSQL-/PostGIS-Unterstützung, transparente SQL-Abfragen, geringer Runtime-Overhead, Wartbarkeit durch eine einzelne Person. Es wird nicht parallel mit mehreren Datenbankbibliotheken gearbeitet.

Das Projekt wird von einer einzelnen Person betrieben, ohne DBA, mit PostgreSQL/PostGIS. Das Schema wird nicht rein relational sein: PostGIS-Geometrien (Stop/Line), JSONB-Escape-Hatches (`provider_meta`, `kind_meta`), berechnete Hash-Spalten (`content_hash` für DisruptionVersion).

## Entscheidung

**Kysely.**

| Kriterium                     | Kysely                                                                                                                                                                                        | Drizzle                                                                                                                                                                                            |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TS-Typsicherheit              | ausgezeichnet — Typen aus einem Schema-Interface abgeleitet, Compile-Zeit-Query-Building                                                                                                      | ausgezeichnet — Schema-first-DX, Typen aus `schema.ts` inferiert                                                                                                                                   |
| Migrationen                   | minimales eingebautes Tooling; Migrationsdateien werden als reines SQL/Query-Builder-Code selbst geschrieben, ausgeführt über `Migrator`                                                      | Drizzle Kit generiert Diff-basierte Migrations-SQL automatisch aus Schema-Änderungen — schnellere Iteration bei einfachen relationalen Tabellen                                                    |
| PostgreSQL/PostGIS            | SQL-first-Design macht `ST_*`-Funktionen, `geometry`/`geography`-Typen und `GIST`-Indizes über die `sql`-Raw-Template-Escape-Hatch erreichbar, ohne gegen die Abstraktion zu kämpfen          | PostGIS-Unterstützung existiert über Extension-Helfer, ist aber weniger ausgereift/stärker auf Workarounds angewiesen; Diff-basierte Auto-Migration passt schlechter zu räumlichen Spalten/Indizes |
| Transparente SQL              | sehr hoch — das gesamte Designzentrum ist „typsicherer Query-Builder, der echtes SQL spiegelt", keine ORM-Abstraktion; deckt sich fast wörtlich mit der Forderung „transparente SQL-Abfragen" | gut mit dem Kern-Query-Builder; dickere Abstraktion bei Nutzung der „relational queries"-API für Joins                                                                                             |
| Runtime-Overhead              | gering — dünner Builder, keine Entity-/Proxy-/Change-Tracking-Schicht                                                                                                                         | gering, vergleichbar                                                                                                                                                                               |
| Wartbarkeit durch eine Person | Schema = ein TS-Interface, vollständig selbst kontrolliert; Migrationen sind reines SQL, vollständig selbst verständlich; kein Diffing-Tool-State zu pflegen                                  | geringerer Boilerplate im Alltag, aber das CLI-Diffing-Tool + generierte Snapshot-Dateien sind ein zweites, zu verstehendes Ding und können mehrdeutige Diffs erzeugen, die allein aufzulösen sind |

Zwei der sechs Kriterien — PostGIS-Unterstützung und transparente SQL — sind genau dort, wo Kyselys SQL-first-Philosophie einen strukturellen Vorteil für ein Projekt hat, das tatsächlich räumliche Abfragen ausführen wird (`ST_DWithin`, `ST_AsGeoJSON`, GIST-Indizes auf Stop-/Line-Geometrie). „Transparente SQL-Abfragen" ist im Rebuild-Plan nahezu wörtlich gefordert.

Für eine einzelne Person, die eine Datenbank ohne DBA betreibt, reduziert „ich kann jederzeit auf `sql\`...\`` zurückgreifen und weiß genau, was ausgeführt wird" das Debugging-Risiko stärker, als „das CLI diffed mein Schema und schreibt Migrationen für mich" Zeit spart — besonders da das Schema dieses Projekts nicht rein relational ist (PostGIS-Geometrien, JSONB, berechnete Hash-Spalten).

**Unabhängig von der Bibliothekswahl**: Migrationen werden handgeschrieben, reviewt und als vorwärtsgerichtete SQL-Dateien über Kyselys `Migrator` (oder einen ebenso schlanken eigenen Runner) ausgeführt. Das neutralisiert Drizzles größten DX-Vorteil ohnehin, da Migrationen so oder so handgeschrieben sind. `kysely-codegen` darf optional einseitig genutzt werden — Typen AUS dem aktuellen DB-Schema generieren, um auf Drift zu prüfen — nie als Quelle der Wahrheit; die SQL-Migrationsdateien bleiben die Quelle der Wahrheit.

## Konsequenzen

- Positiv: hohe SQL-Transparenz, gute PostGIS-Anbindung, ein Migrationsweg, den eine einzelne Person vollständig versteht.
- Negativ: mehr manuelle Arbeit beim Schreiben von Migrationsdateien als mit Drizzles Auto-Diffing; kein automatisches Schema-Diffing-Sicherheitsnetz.
- Diese Entscheidung ist an den Reifegrad der Bibliotheken zum Zeitpunkt August 2026 gebunden und kann revidiert werden, falls sich die PostGIS-Unterstützung von Drizzle vor Beginn von Phase 2 wesentlich ändert.
- Die Annahme erfolgt bewusst vorläufig und pragmatisch, um Phase 1 (technisches Fundament, inkl. Datenbankanbindung) startklar zu machen — sie ersetzt keine tiefere Evaluierung, sondern übernimmt die Empfehlung dieser ADR, damit die Implementierung beginnen kann. Sollte sich die Bibliothekswahl in der praktischen Anwendung (Phase 1/2) als falsch erweisen, bleibt sie gemäß obigem Punkt ausdrücklich revidierbar.

## Alternativen

- **Drizzle**: bessere Out-of-the-box-DX für einfache relationale Schemata und automatische Migrations-Diffs; verworfen wegen schwächerer PostGIS-Reife und geringerer SQL-Transparenz bei komplexeren Abfragen.
- **Rohes `pg`/`postgres.js` ohne Query-Builder**: maximale Transparenz, aber keine TS-Typsicherheit — verworfen, da der Rebuild-Plan explizit TypeScript `strict` und Typsicherheit als Qualitätsanforderung nennt.

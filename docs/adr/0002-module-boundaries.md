# ADR-0002: Modulgrenzen — Anpassungen der vorgeschlagenen `src/`-Struktur

- **Status**: Accepted (bestätigt durch Phase-2-Umsetzung)
- **Datum**: 2026-08-16

## Kontext

Der Rebuild-Plan schlägt folgende Struktur vor und erlaubt ausdrücklich Anpassungen nach Phase 0, sofern sie per ADR begründet werden:

```text
src/
  app/
  modules/
    disruptions/
    operators/
    lines/
    stops/
    map/
    weather/
    source-health/
  providers/
    wiener-linien/
    oebb/
    geosphere/
  platform/
    database/
    http/
    logging/
    security/
  jobs/
  api/
```

Die Bestandsaufnahme der Legacy-Codebasis zeigt konkrete Fachkomplexität, die in der vorgeschlagenen Struktur noch keinen eindeutigen Platz hat: modulübergreifend genutzte Provider-Capabilities, eine starke Tradition reiner, fixture-getesteter Fachfunktionen (`DisruptionKindClassifier`, `DisruptionLocationsTest`), und ein wiederkehrendes Muster totgelegten Bereinigungscodes (`MetricsRepository::purgeOlderThan()` nie aufgerufen).

## Entscheidung

Die vorgeschlagene Struktur ist tragfähig als Ausgangsskelett. Fünf Anpassungen:

1. **`modules/shared/` hinzufügen.** `StaticTransitDataProvider` wird von `modules/lines`, `modules/stops` und indirekt `modules/map` konsumiert. Ohne ein gemeinsames Zuhause würde entweder ein Modul den Port künstlich „besitzen", oder er würde dupliziert. `modules/shared/` beherbergt modulübergreifende Ports/DTOs (Provider-/Operator-Referenztypen, `StaticTransitDataProvider`), die nicht eindeutig genau einem Modul gehören.

2. **Provider-Capability-Interfaces gehören dem konsumierenden Modul, nicht `providers/*`.** `modules/disruptions` definiert `DisruptionProvider`; `providers/wiener-linien` und `providers/oebb` implementieren es jeweils. Das ist eine Dependency-Inversion-Regel: `modules/*` bleibt der stabile Kern, `providers/*` bleibt austauschbar/pluggable — passend zum expliziten Ziel des Rebuild-Plans, dass weitere Verkehrsunternehmen ohne Änderungen am Kernmodell ergänzt werden können.

3. **Reine Fachregeln bekommen einen eigenen Unterordner** `modules/disruptions/domain/` — Kind-Klassifikator, Dedup/Gruppierungs-Hash+Zeitfenster-Algorithmus, Standort-Präzisions-Ableitung, getrennt von Repository-/Controller-Code. Das bildet direkt die stärkste Eigenschaft der Legacy-Codebasis nach (fixture-getestete reine Funktionen wie `DisruptionKindClassifierTest`, `DisruptionLocationsTest`) und erfüllt die Vorgabe „Unit-Tests für fachliche Normalisierung" strukturell, nicht nur durch Konvention.

4. **`jobs/` bleibt reine Orchestrierung.** Fachlogik (Validierung, Dedup, Persistenz) lebt in den Modulen; `jobs/` löst nur einen Provider-Client auf, ruft Modul-Funktionen in Sequenz auf und behandelt CLI-Argumente/Exit-Codes. Lauf-Buchführung (`ImportRun`, `SourceStatus`) wird zentral in `modules/source-health/` gebündelt und von jedem Job aufgerufen — nicht pro Provider dupliziert. Das vermeidet direkt den in Legacy gefundenen Fehler, dass `import_metrics`s Bereinigungsmethode existiert, aber nirgends aufgerufen wird: Lauf-Buchführung wird so zu einem einzigen, gemeinsamen, testbaren Code-Pfad statt verstreuter Pro-Importer-Logik.

5. **`api/` behält eine eigene Public-Response-DTO-Zuordnung, getrennt von modul-internen DTOs.** Zweistufige Übersetzung: Provider-roh → kanonisches internes Modell (in `modules/*`) → öffentliche API-Vertragsform (in `api/`). Das verallgemeinert die Vorgabe „Provider-Felder dürfen das Frontend nicht erreichen" um eine Stufe: auch interne Modul-DTOs dürfen nicht direkt als öffentliche API-Form durchsickern, da beide unterschiedliche Stabilitäts-/Versionierungsbedürfnisse haben.

Ergänzend: `DeletionGuard` (das generische 50%/≤5-Zeilen-Schwellenwert-Muster aus Legacy) startet in `modules/disruptions/domain/` (heute einziger Konsument); eine Beförderung nach `platform/` erfolgt erst, wenn ein zweites Modul dieselbe generische Policy benötigt.

`platform/security` und `platform/http` werden unverändert wie vorgeschlagen bestätigt.

6. **`platform/errors/` als fünftes `platform/*`-Unterverzeichnis ergänzt** (während der Phase-1-Umsetzung festgestellt, nicht ursprünglich in Phase 0 vorgesehen). Enthält `AppError` und die einheitliche Fehler-Envelope-Erzeugung (`{error:{code,message,details?}}`, siehe [ADR-0006](./0006-api-envelope-and-pagination.md)). Begründung: dieses Primitiv ist echte modulübergreifende Infrastruktur, die `app/` (der Hono-`onError`-Hook) sofort braucht und die jede künftige `modules/*`/`api/*`-Schicht ab Phase 2 wiederverwenden wird. Es passt weder zu `platform/http` (dort reserviert für den ausgehenden SSRF-sicheren Client) noch zu `platform/security` (dort reserviert für HTML-Sanitizing), und `app/` selbst soll dünnes Bootstrap bleiben statt eine eigene Fehler-Taxonomie zu besitzen.

## Konsequenzen

- Positiv: klare Eigentümerschaft für modulübergreifende Konzepte; testbare Fachlogik strukturell erzwungen statt konventionsbasiert; Lauf-Buchführung kann nicht mehr pro Job separat vergessen werden.
- Negativ: eine zusätzliche Ebene (`modules/shared/`, `modules/disruptions/domain/`, `platform/errors/`) gegenüber der ursprünglich vorgeschlagenen flachen Struktur.

## Alternativen

- **Struktur unverändert übernehmen**: einfacher, aber keine klare Heimat für modulübergreifende Ports; Provider-Interfaces bei `providers/*` zu belassen hätte die Dependency-Richtung umgekehrt (Module hingen von Provider-Paketen ab statt umgekehrt) — verworfen, da das dem Ziel „neue Anbieter ohne Kernmodell-Änderung" widerspricht.
- **`DeletionGuard` sofort nach `platform/` heben**: verworfen als verfrühte Abstraktion bei nur einem Konsumenten.

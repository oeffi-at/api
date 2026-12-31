# Claude Code Project Instructions

## Vor jeder Aufgabe

Lies [`docs/PROJECT_GUIDE.md`](docs/PROJECT_GUIDE.md).

Je nach Aufgabe zusätzlich, soweit relevant:

- Architektur/API → `docs/ARCHITECTURE.md` und die betroffenen ADRs in `docs/adr/`
- Selbstbetrieb → `docs/DEPLOYMENT.md`
- geplante oder künftige Arbeit → `ROADMAP.md`
- API-Vertragsänderung → `openapi/openapi.json` und die betroffenen Dateien in `src/api/v1/`

Große Dokumente müssen bei trivialen Aufgaben nicht vollständig gelesen werden.

## Scope

- Nur den ausdrücklich beauftragten Scope bearbeiten.
- Keine ungefragten Features und keine großflächigen Refactorings.
- Andere Repositories nicht ändern, wenn der Auftrag sie nicht umfasst.

## Cross-Repo

Betrifft ein Feature Backend und Frontend: zuerst Backend/API inklusive finalem OpenAPI-Vertrag, danach das Frontend (`oeffi-at/web`) als eigener Auftrag.

## Fehlende Information

Keine Schnittstellen oder Systemzustände erfinden. Aktuellen Code, Tests und OpenAPI prüfen; was sich nicht klären lässt, ausdrücklich als offen benennen.

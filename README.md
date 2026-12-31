# öffi.at – Schnittstelle (API)

**Deutsch** · [English](#english)

`oeffi-api` sammelt Störungen, Fahrpläne und Abfahrten der Wiener Öffis, bereitet sie auf und stellt sie als JSON-Schnittstelle bereit. Sie ist das Backend von [öffi.at](https://öffi.at); die Website liegt in [`oeffi-at/web`](https://github.com/oeffi-at/web).

öffi.at ist ein unabhängiges, kostenloses Privatprojekt und steht weder mit den Wiener Linien noch mit den ÖBB in Verbindung.

## So funktioniert es

```mermaid
flowchart LR
  WL["Wiener Linien"] --> I["Importe<br>prüfen, vereinheitlichen,<br>zusammenfassen"]
  OEBB["ÖBB"] --> I
  GEO["GeoSphere<br>(Wetter)"] --> I
  I --> DB[("PostgreSQL<br>+ PostGIS")]
  DB --> API["API /v1"]
  WL -->|"Echtzeit-Abfahrten,<br>Verbindungen"| API
  R[("Redis-Cache<br>(optional)")] <--> API
  API --> WEB["Website, Feeds"]
```

1. **Importieren:** Alle fünf Minuten holt ein Job die Störungen, Meldungen und Wetterdaten. Einmal am Tag kommen Liniennetz, Haltestellen und Soll-Fahrplan dazu.
2. **Prüfen:** Jede Antwort wird auf Form und Plausibilität geprüft. Liefert eine Quelle nichts oder Unsinn, bleiben die vorhandenen Daten erhalten.
3. **Vereinheitlichen:** Meldungen aller Betreiber landen im selben Format. Der Import erkennt die Art (Störung, Bauarbeiten, Aufzug, Haltestellenänderung …), betroffene Linien und Haltestellen und fasst zusammen, was zum selben Vorfall gehört.
4. **Verlauf speichern:** Ändert sich ein Text oder eine Zeit, entsteht eine neue Version. So lässt sich eine Störung später nachlesen und auswerten.
5. **Übersetzen (optional):** Neue Texte der Wiener Linien werden maschinell ins Englische übersetzt. Das deutsche Original bleibt maßgeblich.
6. **Ausliefern:** Die API liest aus der Datenbank. Echtzeit-Abfahrten und Verbindungen fragt sie im Moment der Anfrage bei den Wiener Linien ab.

Gespeichert werden keine vollständigen IP-Adressen und keine Nutzerprofile.

| Ordner              | Inhalt                                                 |
| ------------------- | ------------------------------------------------------ |
| `src/providers/`    | Anbindung der Datenquellen                             |
| `src/modules/`      | Fachlogik: Störungen, Linien, Haltestellen, Fahrplan … |
| `src/jobs/`         | Importe und andere Hintergrundaufgaben                 |
| `src/api/v1/`       | Endpunkte                                              |
| `src/platform/`     | Datenbank, HTTP, Sicherheit, Cache, Protokollierung    |
| `openapi/`          | Vertrag der Schnittstelle, aus dem Code erzeugt        |
| `docs/`, `docs/adr` | Architektur, Betrieb und begründete Entscheidungen     |

Technik: Node.js 24, TypeScript, [Hono](https://hono.dev), [Kysely](https://kysely.dev), PostgreSQL mit PostGIS, optional Redis.

## Lokal starten

Voraussetzungen: Node.js 24, [pnpm](https://pnpm.io) und Docker für die Datenbank.

```bash
cp .env.example .env
docker compose up -d db
pnpm install
pnpm migrate
pnpm dev
```

Die API läuft dann auf `http://localhost:3000`. Zum Testen: `curl http://localhost:3000/v1/health`. Unter `http://localhost:3000/docs` liegt eine Swagger-Oberfläche zum Nachschlagen und Ausprobieren (Schalter `API_DOCS_ENABLED`).

Anfangs ist die Datenbank leer. Diese Befehle holen Liniennetz, Haltestellen und aktuelle Störungen der Wiener Linien:

```bash
pnpm job:import:wiener-linien-static
pnpm job:import:wiener-linien-monitor-static
pnpm job:import:wiener-linien
```

Soll die Website lokal darauf zugreifen, trage in `.env` ein: `ALLOWED_ORIGINS=http://localhost:5173`. Alle Einstellungen stehen kommentiert in [`.env.example`](.env.example). Redis, E-Mail-Benachrichtigungen und Übersetzung sind ohne Einstellung aus.

## Prüfen

| Befehl                           | Zweck                                       |
| -------------------------------- | ------------------------------------------- |
| `pnpm lint`, `pnpm format:check` | ESLint und Prettier                         |
| `pnpm typecheck`                 | Typprüfung                                  |
| `pnpm test`                      | Unit-Tests                                  |
| `pnpm test:integration`          | Tests gegen eine echte Datenbank            |
| `pnpm openapi:generate`          | Vertrag `openapi/openapi.json` neu erzeugen |
| `pnpm openapi:check`             | Prüfen, ob der Vertrag zum Code passt       |

**Achtung:** Die Integrationstests leeren ganze Tabellen. Sie brauchen deshalb eine eigene Wegwerf-Datenbank in `.env.test` (Vorlage: [`.env.test.example`](.env.test.example)).

## Schnittstelle nutzen

Alle Endpunkte liegen unter `/v1` und sind in [`openapi/openapi.json`](openapi/openapi.json) beschrieben. Die laufende Schnittstelle ist für öffi.at gedacht: Browser-Anfragen anderer Websites werden abgelehnt, und eine Verfügbarkeit wird nicht zugesagt. Für eigene Projekte betreibe bitte eine eigene Installation oder nutze die [Einbettungen von öffi.at](https://öffi.at/einbetten).

## Betrieb

Die API lässt sich mit und ohne Docker selbst betreiben. Anleitung mit Importen, Wartungsbefehlen, Cache und Benachrichtigungen: [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

## Weitere Dokumentation

- [Projektregeln](docs/PROJECT_GUIDE.md)
- [Architektur](docs/ARCHITECTURE.md) und [Entscheidungen (ADRs)](docs/adr/)
- [Offene Punkte](ROADMAP.md)

## Mitmachen

Fehler und Ideen gern als [Issue](https://github.com/oeffi-at/api/issues). Sicherheitslücken bitte nicht öffentlich melden, sondern wie in [`SECURITY.md`](SECURITY.md) beschrieben.

Wer mit Claude Code arbeitet, aktiviert bitte einmal je Klon `git config core.hooksPath .githooks`. Der Hook hält Links auf Claude-Code-Sessions aus Commit-Nachrichten heraus.

## Lizenz

Copyright © 2026 Klaus Kirnbauer. Der Quellcode steht unter der [AGPL-3.0](LICENSE): Du darfst ihn nutzen, ändern und weitergeben. Betreibst du eine geänderte Fassung als Dienst, musst du deren Quellcode ebenfalls unter dieser Lizenz anbieten.

Name und Logo „öffi.at“ gehören nicht dazu. Die Daten haben eigene Bedingungen, siehe [`NOTICE.md`](NOTICE.md).

---

# English

`oeffi-api` collects disruptions, timetables and departures for public transport in Vienna, processes them and serves them as a JSON API. It is the backend of [öffi.at](https://öffi.at); the website lives in [`oeffi-at/web`](https://github.com/oeffi-at/web).

öffi.at is an independent, free, private project and is not affiliated with Wiener Linien or ÖBB.

## How it works

1. **Import:** Every five minutes a job fetches disruptions, notices and weather data. Once a day it also fetches the network, stops and scheduled timetable.
2. **Check:** Every response is checked for structure and plausibility. If a source returns nothing or nonsense, the existing data is kept.
3. **Unify:** Notices from all operators end up in the same format. The import detects the type (disruption, construction works, lift, stop change …) and the affected lines and stops, and groups what belongs to the same incident.
4. **Keep the history:** When a text or time changes, a new version is stored, so a disruption can be read and analysed later.
5. **Translate (optional):** New Wiener Linien texts are machine-translated into English. The German original remains authoritative.
6. **Serve:** The API reads from the database. Real-time departures and journeys are requested from Wiener Linien at the moment of the request.

No full IP addresses and no user profiles are stored.

| Folder              | Content                                                |
| ------------------- | ------------------------------------------------------ |
| `src/providers/`    | Connections to the data sources                        |
| `src/modules/`      | Domain logic: disruptions, lines, stops, timetable …   |
| `src/jobs/`         | Imports and other background jobs                      |
| `src/api/v1/`       | Endpoints                                              |
| `src/platform/`     | Database, HTTP, security, cache, logging               |
| `openapi/`          | API contract, generated from the code                  |
| `docs/`, `docs/adr` | Architecture, operations and design decisions (German) |

Built with Node.js 24, TypeScript, [Hono](https://hono.dev), [Kysely](https://kysely.dev), PostgreSQL with PostGIS and, optionally, Redis.

## Run locally

Requirements: Node.js 24, [pnpm](https://pnpm.io), and Docker for the database.

```bash
cp .env.example .env
docker compose up -d db
pnpm install
pnpm migrate
pnpm dev
```

The API then runs on `http://localhost:3000`. To test it: `curl http://localhost:3000/v1/health`. A Swagger UI for browsing and trying the endpoints is at `http://localhost:3000/docs` (switch: `API_DOCS_ENABLED`).

The database is empty at first. These commands fetch the network, stops and current disruptions from Wiener Linien:

```bash
pnpm job:import:wiener-linien-static
pnpm job:import:wiener-linien-monitor-static
pnpm job:import:wiener-linien
```

To let a local copy of the website access the API, set `ALLOWED_ORIGINS=http://localhost:5173` in `.env`. All settings are documented in [`.env.example`](.env.example) (in German). Redis, email notifications and translation are off unless configured.

## Checks

| Command                          | Purpose                                        |
| -------------------------------- | ---------------------------------------------- |
| `pnpm lint`, `pnpm format:check` | ESLint and Prettier                            |
| `pnpm typecheck`                 | type check                                     |
| `pnpm test`                      | unit tests                                     |
| `pnpm test:integration`          | tests against a real database                  |
| `pnpm openapi:generate`          | regenerate the contract `openapi/openapi.json` |
| `pnpm openapi:check`             | check that the contract matches the code       |

**Warning:** The integration tests empty entire tables. They need their own disposable database in `.env.test` (template: [`.env.test.example`](.env.test.example)).

## Using the API

All endpoints are under `/v1` and described in [`openapi/openapi.json`](openapi/openapi.json). The live API is meant for öffi.at: browser requests from other websites are rejected, and availability is not guaranteed. For your own projects, please run your own installation or use the [embeds from öffi.at](https://öffi.at/einbetten).

## Self-hosting

You can run the API yourself, with or without Docker. Guide (German): [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

## Contributing

Bugs and ideas are welcome as [issues](https://github.com/oeffi-at/api/issues). Please do not report security vulnerabilities publicly; follow [`SECURITY.md`](SECURITY.md) instead.

If you work with Claude Code, please run `git config core.hooksPath .githooks` once per clone. The hook keeps links to Claude Code sessions out of commit messages.

## Licence

Copyright © 2026 Klaus Kirnbauer. The source code is licensed under the [AGPL-3.0](LICENSE): you may use, change and share it. If you run a modified version as a service, you must offer its source code under the same licence.

The name and logo “öffi.at” are not included. The data has its own terms, see [`NOTICE.md`](NOTICE.md).

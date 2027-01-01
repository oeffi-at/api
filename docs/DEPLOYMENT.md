# Selbstbetrieb

Die API ist ein einzelner Node-Prozess mit einer PostgreSQL-Datenbank. Die Importe sind eigene, kurze Programme, die ein Scheduler deiner Wahl regelmäßig startet.

## Voraussetzungen

- PostgreSQL mit PostGIS (entwickelt und getestet mit PostgreSQL 16 und PostGIS 3.4)
- Node 24 und pnpm, oder Docker
- optional Redis als Cache

Alle Einstellungen kommen aus Umgebungsvariablen. Sie stehen kommentiert in [`.env.example`](../.env.example). Zugangsdaten gehören nicht ins Repository.

## Ohne Docker

```bash
pnpm install --frozen-lockfile
pnpm build
cp .env.example .env                                     # Werte eintragen
node --env-file=.env dist/platform/database/cli/migrate.js
node --env-file=.env dist/app/server.js
```

Der Release-Workflow (`.github/workflows/release.yml`) baut dasselbe als ZIP mit `dist` und den nötigen Paketen.

## Mit Docker

Datenbank, Redis und API zusammen:

```bash
docker compose --profile app up --build
```

Die Migrationen laufen dabei vor dem Start der API. Ohne `--profile app` starten nur Datenbank und Redis, etwa für die Entwicklung. Die Zugangsdaten in `docker-compose.yml` sind nur für den eigenen Rechner gedacht.

Einzeln mit eigener Datenbank:

```bash
docker build -t oeffi-api .
docker run --rm --env-file .env oeffi-api node dist/platform/database/cli/migrate.js
docker run -d --env-file .env -p 3000:3000 oeffi-api
```

`docker run --env-file` übernimmt Kommentare hinter einem Wert mit. Setze sie in dieser Datei in eine eigene Zeile. Im Container ist `localhost` der Container selbst; `DB_HOST` muss auf den Datenbank-Server zeigen.

Fertige Images werden nicht veröffentlicht.

## Aktualisieren

Neue Version bauen, `migrate.js` ausführen, Prozess neu starten. Migrationen laufen nicht automatisch beim Start der API. `GET /v1/health` antwortet mit 200, wenn die Datenbank erreichbar ist, sonst mit 503.

## Importe

| Programm                            | Empfohlener Takt | Inhalt                                          |
| ----------------------------------- | ---------------- | ----------------------------------------------- |
| `dist/jobs/run-frequent-imports.js` | alle 5 Minuten   | Störungen, Meldungen, Wetter, Übersetzungen     |
| `dist/jobs/run-daily-imports.js`    | täglich          | Liniennetz, Haltestellen, Steige, Soll-Fahrplan |

Jeder Import schützt sich mit einer Sperre in der Datenbank gegen einen zweiten gleichzeitigen Lauf. Schlägt eine Quelle fehl, laufen die anderen weiter, und das Programm endet mit einem Fehlercode.

```bash
node --env-file=.env dist/jobs/run-daily-imports.js
docker compose --profile app run --rm api node dist/jobs/run-daily-imports.js
```

Kann dein Scheduler nur ein Skript ohne Argumente starten, nimm `deploy/cron/run-frequent-imports.sh` und `deploy/cron/run-daily-imports.sh`. Sie liegen auch im Release-ZIP und lesen die Einstellungen aus `../config/.env` neben dem App-Ordner; `ENV_FILE` nennt eine andere Datei.

Der erste Lauf braucht beide Programme: zuerst `run-daily-imports`, dann `run-frequent-imports`. Der Soll-Fahrplan lädt große Dateien; mit `TIMETABLE_FEEDS=` lässt er sich abschalten.

API-Prozess und Importe brauchen dieselben Werte für Datenbank, Redis, `OEBB_ENABLED` und Benachrichtigungen.

## Hinter einem Proxy

`TRUSTED_PROXY_IPS` nennt die Proxys, deren Weiterleitungs-Header gelten (siehe `.env.example`). `ALLOWED_ORIGINS`, `PUBLIC_SITE_URL` und `PUBLIC_API_URL` stellst du auf deine eigenen Adressen ein.

## Optionale Teile

- **Redis** ([ADR-0021](./adr/0021-optionaler-redis-cache.md)): `REDIS_URL` setzen. Ohne den Wert läuft alles ohne Cache.
- **E-Mail-Benachrichtigungen** ([ADR-0022](./adr/0022-betriebs-benachrichtigungen.md)): `NOTIFY_TRANSPORT` und die zugehörigen Werte setzen.
- **Übersetzung DE → EN** ([ADR-0034](./adr/0034-machine-translation-enrichment.md)): `TRANSLATION_ENABLED=true` und die Azure-Werte setzen. Nur der Importjob braucht sie.
- **Verbindungssuche** ([ADR-0056](./adr/0056-routenplanung-wl-routing.md)): `ROUTING_ENABLED=true`.
- **Haltestellen aus ganz Österreich** ([ADR-0057](./adr/0057-mvo-daten-oesterreich.md)): `MVO_STATIONS_ENABLED=true` sowie `MVO_USERNAME` und `MVO_PASSWORD` eines Kontos bei den Mobilitätsverbünden, dort die Lizenz für Datensatz 46 angenommen. Der Import läuft in `run-daily-imports` nach dem Wiener-Linien-Verzeichnis, einzeln mit `dist/jobs/import-mvo-stations.js`, und meldet sich als Quelle `stations_mvo`. Ohne Schalter wendet er nur noch das Alterslimit auf früher importierte Haltestellen an. Die Haltestellen erscheinen erst, wenn die API Gebiete außerhalb Wiens anbietet.
- **Swagger-Oberfläche** unter `/docs`: `API_DOCS_ENABLED=true`, gedacht für die Entwicklung.

## Wartung

`node dist/platform/database/cli/oeffi-cli.js` (lokal `pnpm cli`) öffnet ein Menü mit Status, Suche nach Störungen und Pflege redaktioneller Hinweise. Die einzelnen Werkzeuge liegen unter `src/platform/database/cli/` und sind in `package.json` als `db:*` eingetragen. Werkzeuge, die gespeicherte Störungen umbauen, zeigen ohne `--force` nur eine Vorschau. Ausnahme ist `db:reset-disruptions`: Es leert die Störungstabellen und ist nur für leere oder lokale Datenbanken gedacht. Sichere die Datenbank vor jedem Lauf mit `--force`.

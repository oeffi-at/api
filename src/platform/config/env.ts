// SPDX-FileCopyrightText: 2026 Klaus Kirnbauer
// SPDX-License-Identifier: AGPL-3.0-only

import { z } from 'zod'

import { DEFAULT_TRUSTED_PROXY_IPS } from '../security/client-ip.js'

// A bare comma-separated list ("a.example.com,b.example.com") — not JSON —
// to stay consistent with the rest of this schema's plain string env vars
// and be trivially editable in a .env without escaping. A
// factory (not a shared schema + chained `.default()`) because Zod v4
// requires `.default()` on a transformed schema to supply the transform's
// *output* type, not the pre-transform string.
function commaSeparatedList(defaultRaw: string) {
  return z
    .string()
    .default(defaultRaw)
    .transform((v) =>
      v
        .split(',')
        .map((host) => host.trim())
        .filter((host) => host.length > 0),
    )
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  DB_HOST: z.string().min(1),
  DB_PORT: z.coerce.number().int().positive().default(5432),
  DB_NAME: z.string().min(1),
  DB_USER: z.string().min(1),
  DB_PASSWORD: z.string().min(1),
  // z.coerce.boolean() would treat the string "false" as truthy (JS
  // Boolean("false") === true) — use an explicit enum + transform instead.
  DB_SSL: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  DB_POOL_MAX: z.coerce.number().int().positive().default(5),
  // Obergrenze je SQL-Anweisung im API-Prozess (server.ts), in ms; 0 schaltet
  // sie ab. Eine hängende Abfrage hielte sonst einen der wenigen Pool-Slots
  // unbegrenzt fest, und nach DB_POOL_MAX solchen Anfragen antwortet die ganze
  // API mit 503. Cronjobs und CLIs setzen sie nicht (lange Importe/Backfills).
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().nonnegative().default(30_000),

  // Wiener Linien OGD real-time feeds — public, no API key.
  WL_DISRUPTIONS_FEED_URL: z
    .string()
    .url()
    .default('https://www.wienerlinien.at/ogd_realtime/trafficInfoList'),
  WL_NEWS_FEED_URL: z.string().url().default('https://www.wienerlinien.at/ogd_realtime/newsList'),

  // ÖBB verkehrsmeldungen RSS/XML feed — public, no API key. Same URL
  // legacy used (state=vienna, type=baustelle,streckeninfo) — see
  // docs/adr/0009-oebb-category-and-state-mapping.md.
  OEBB_FEED_URL: z
    .string()
    .url()
    .default(
      'https://www.unsereoebb.at/verkehrsmeldungen~state=vienna~type=baustelle,streckeninfo~.xml',
    ),

  // Kill-Switch für die ÖBB-Verkehrsmeldungen (ADR-0026), standardmäßig
  // `true` (Quelle aktiv). Bei `false` überspringt jobs/import-oebb.ts
  // dann den Abruf vollständig und api/v1/router.ts blendet provider:"oebb"
  // aus jeder öffentlichen Antwort aus — bereits importierte Zeilen bleiben
  // in der Datenbank erhalten. Er muss für den
  // API-Prozess und für die Importe gleich gesetzt sein.
  OEBB_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),

  // Static Wiener Linien network data (stops + line geometry) — Stadt Wien
  // Open Data WFS (data.wien.gv.at), not wienerlinien.at's own OGD API;
  // scoped down from legacy's 6 sources to these 2 (see
  // docs/adr/0011-static-data-scope-and-map-endpoint.md). Separate,
  // larger byte-cap/timeout than HTTP_MAX_RESPONSE_BYTES below — these
  // WFS responses run several MB (~6.6MB/~4MB observed), unlike the
  // real-time feeds that default is sized for.
  WL_STATIC_LINES_WFS_URL: z
    .string()
    .url()
    .default(
      'https://data.wien.gv.at/daten/geo?service=WFS&request=GetFeature&version=1.1.0&typeName=ogdwien:OEFFLINIENOGD&srsName=EPSG:4326&outputFormat=json',
    ),
  WL_STATIC_STATIONS_WFS_URL: z
    .string()
    .url()
    .default(
      'https://data.wien.gv.at/daten/geo?service=WFS&request=GetFeature&version=1.1.0&typeName=ogdwien:OEFFHALTESTOGD&srsName=EPSG:4326&outputFormat=json',
    ),
  WL_STATIC_DATA_TOTAL_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  WL_STATIC_DATA_MAX_RESPONSE_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(20 * 1024 * 1024),

  // GeoSphere Austria Data Hub — public, no API key. Same dataset/station
  // legacy used (10-minute TAWES station readings, Vienna/Hohe Warte).
  // Timeouts/byte cap reuse the shared HTTP_* settings below, same as the
  // Wiener Linien/ÖBB clients (docs/adr/0010-weather-context-shape.md).
  GEOSPHERE_BASE_URL: z.string().url().default('https://dataset.api.hub.geosphere.at'),
  GEOSPHERE_STATION_ID: z.string().min(1).default('11035'),
  GEOSPHERE_HOT_THRESHOLD_CELSIUS: z.coerce.number().default(30.0),

  // platform/http SafeHttpClient — mirrors legacy SafeHttpClient's separate
  // connect/total timeouts (docs/ARCHITECTURE.md §5).
  HTTP_CONNECT_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  HTTP_TOTAL_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  HTTP_MAX_RESPONSE_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 1024 * 1024),

  // platform/media — mirrored news images, stored in disruption_media
  // itself (migration 20260917100000) and served back out via
  // GET /v1/media/{file} (port of legacy api/media/index.php). No storage
  // path config: nothing is written to local disk.
  MEDIA_URL_PREFIX: z.string().min(1).default('/v1/media/'),
  MEDIA_MAX_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 1024 * 1024),
  MEDIA_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  // Legacy default: wienerlinien.at + unsereoebb.at (+ www variants; news_media_allowed_hosts). Extended beyond
  // legacy with stwlciptstruct828prod.blob.core.windows.net: Wiener Linien
  // moved its newsList "Skizze" graphics off wienerlinien.at to this exact
  // Azure Blob Storage host at some point after legacy was written (verified
  // live 2026-08-30 — every `<img src>` in the current newsList feed points
  // there). Deliberately the exact hostname, not a `*.blob.core.windows.net`
  // wildcard — that would allowlist the entire shared Azure blob namespace,
  // turning this into an open SSRF/hotlink relay for anyone else's tenant.
  MEDIA_ALLOWED_HOSTS: commaSeparatedList(
    'wienerlinien.at,www.wienerlinien.at,unsereoebb.at,www.unsereoebb.at,stwlciptstruct828prod.blob.core.windows.net',
  ),

  // modules/source-health — ImportRun retention, enforced from day one
  // (docs/ARCHITECTURE.md §6), unlike legacy's never-invoked purgeOlderThan().
  IMPORT_RUN_RETENTION_DAYS: z.coerce.number().int().positive().default(90),

  // Deliberately unset in every normal deployment — the deletion guard's
  // built-in 50% threshold (domain/deletion-guard.ts) should always apply.
  // Only ever set temporarily, for one manual run, right after a from-
  // scratch historical migration whose "active" rows reflect an old
  // snapshot rather than today's live feed (see
  // disruptions-repository.ts's ImportBatchParams.deletionGuardMaxRatio) —
  // then unset again immediately.
  DELETION_GUARD_MAX_RATIO: z.coerce.number().min(0).max(1).optional(),

  // Same escape hatch as DELETION_GUARD_MAX_RATIO above, but standalone
  // for the static_data job instead of reusing the shared variable — the
  // two jobs run independently, and a value set for
  // a one-time stops cleanup must not accidentally also loosen the
  // real-time disruptions guard if both jobs happen to run in the same
  // window. Deliberately unset in every normal deployment — only ever
  // set for a single manual run, then removed again immediately.
  STATIC_DATA_DELETION_GUARD_MAX_RATIO: z.coerce.number().min(0).max(1).optional(),

  // Same escape hatch again, standalone for the monitor_static job — needed
  // once, for the ADR-0033 identity cutover (old HALTESTELLEN_ID/STEIG_ID
  // ids vs. the new DIVA/identity-based ones make nearly every existing row
  // look "missing" on the first run against a database populated by the
  // old source). Deliberately unset in every normal deployment — set for a
  // single manual run right after deploying that migration, then removed
  // again immediately.
  MONITOR_STATIC_DELETION_GUARD_MAX_RATIO: z.coerce.number().min(0).max(1).optional(),

  // Soll-Fahrplan aus GTFS (ADR-0055). Both feeds are large ZIP archives
  // (Wiener Linien ~100 MB, ÖBB ~175 MB, verified 2026-12-13), streamed to a
  // temporary file and re-checked daily with ETag/Last-Modified.
  TIMETABLE_FEEDS: z
    .string()
    .default('wiener-linien,oebb')
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    ),
  TIMETABLE_WL_GTFS_URL: z
    .string()
    .url()
    .default('https://www.wienerlinien.at/ogd_realtime/doku/ogd/gtfs/gtfs.zip'),
  // `{year}` = timetable year (the ÖBB file `GTFS_Fahrplan_2026.zip` covers
  // 14.12.2025–12.12.2026). The job tries the coming, the current and the
  // previous year, in that order (feed-url.ts).
  TIMETABLE_OEBB_GTFS_URL: z
    .string()
    .min(1)
    .default('https://static.web.oebb.at/open-data/soll-fahrplan-gtfs/GTFS_Fahrplan_{year}.zip'),
  TIMETABLE_DOWNLOAD_TIMEOUT_MS: z.coerce.number().int().positive().default(600_000),
  TIMETABLE_MAX_DOWNLOAD_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(400 * 1024 * 1024),
  // A new feed version with fewer trips than this share of the active one
  // is rejected as a probably truncated feed (deletion guard).
  TIMETABLE_MIN_TRIP_RATIO: z.coerce.number().min(0).max(1).default(0.8),
  // Warn (source status + operations mail) when the active feed ends within
  // this many days.
  TIMETABLE_EXPIRY_WARNING_DAYS: z.coerce.number().int().min(0).default(14),

  // Data platform of the Mobilitätsverbünde Österreich (ADR-0057). Only the
  // timetable job reads these; without username and
  // password the MVO import stays off. Never logged (src/providers/mvo/).
  MVO_USERNAME: z.string().optional(),
  MVO_PASSWORD: z.string().optional(),
  // A stored MVO version older than this many days is switched off even if
  // its calendar still runs (licence 6(a), L1).
  MVO_MAX_VERSION_AGE_DAYS: z.coerce.number().int().positive().default(7),
  // Imports the Austrian station register (MVO data set 46) into
  // monitor_stations (ADR-0057, Task 4c). Off by default; the public API only shows stations of the region wien until Task 6.
  MVO_STATIONS_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),

  // Abfahrtsmonitor ("Spätere Phasen") — five real Wiener Linien Open Data
  // CSVs under wienerlinien.at's own actively-maintained OGD directory
  // (updated daily, verified live 2026-09-19), see
  // docs/adr/0033-wl-ogd-source-migration.md. Not the same host/dataset as
  // WL_STATIC_*_WFS_URL above (WFS geometry feeds for the map, Phase 5
  // module 3).
  //
  // Replaces `data.wien.gv.at/csv/wienerlinien-ogd-{haltestellen,steige,
  // linien}.csv` (ADR-0013's original source) — that host's own
  // `wienerlinien-ogd-version.csv` reports it frozen since 2020-01-10 and no
  // longer tracks new stops, renames, or line changes (the ADR-0033 trigger:
  // a real stop rename, "Ring/Volkstheater U" → "Parlament, U Volkstheater",
  // already live at this URL but absent from the frozen one).
  WL_MONITOR_STATIONS_CSV_URL: z
    .string()
    .url()
    .default('https://www.wienerlinien.at/ogd_realtime/doku/ogd/wienerlinien-ogd-haltestellen.csv'),
  // haltepunkte.csv — one row per queryable stop point (StopID), the finer
  // granularity `haltestellen.csv` (DIVA-level station groups) rolls up.
  // StopID is empirically the same numbering space as the legacy
  // `RBL_NUMMER` (verified live against real, currently-served stops — see
  // the ADR) and is what `WL_MONITOR_REALTIME_BASE_URL` is queried by.
  WL_MONITOR_STOPS_CSV_URL: z
    .string()
    .url()
    .default('https://www.wienerlinien.at/ogd_realtime/doku/ogd/wienerlinien-ogd-haltepunkte.csv'),
  // steige.csv — StopID;Platform only in this source (the line/direction
  // assignment that used to live here moved to fahrwegverlaeufe.csv below).
  WL_MONITOR_PLATFORMS_CSV_URL: z
    .string()
    .url()
    .default('https://www.wienerlinien.at/ogd_realtime/doku/ogd/wienerlinien-ogd-steige.csv'),
  WL_MONITOR_LINES_CSV_URL: z
    .string()
    .url()
    .default('https://www.wienerlinien.at/ogd_realtime/doku/ogd/wienerlinien-ogd-linien.csv'),
  // fahrwegverlaeufe.csv — LineID;PatternID;StopSeqCount;StopID;Direction.
  // The line↔stop↔direction assignment previously denormalized directly onto
  // steige.csv rows now lives here instead, one row per (line, route
  // pattern, stop). See monitor-static-mapping.ts's `mapMonitorStaticBatch`
  // for how multiple patterns per (LineID, Direction) are collapsed.
  WL_MONITOR_ROUTES_CSV_URL: z
    .string()
    .url()
    .default(
      'https://www.wienerlinien.at/ogd_realtime/doku/ogd/wienerlinien-ogd-fahrwegverlaeufe.csv',
    ),
  // ogd_realtime, not data.wien.gv.at — the live departures API itself
  // (verified live 2026-09-19: GET {base}?stopId=<n> returns real
  // departures; `rbl` is the same query, kept working by Wiener Linien but
  // marked "(veraltet)" in their own current interface docs — see ADR-0033).
  WL_MONITOR_REALTIME_BASE_URL: z
    .string()
    .url()
    .default('https://www.wienerlinien.at/ogd_realtime/monitor'),
  // Open-Data-Routing der Wiener Linien (EFA), je Anfrage an GET /v1/journeys
  // (ADR-0056). Live geprüft 2026-12-19.
  WL_ROUTING_BASE_URL: z
    .string()
    .url()
    .default('https://www.wienerlinien.at/ogd_routing/XML_TRIP_REQUEST2'),
  // Schalter für die Verbindungssuche (GET /v1/journeys, GET /v1/places,
  // ADR-0056). Standardmäßig aus: dann antworten beide
  // Endpunkte 503 `routing_disabled`, ohne die Wiener Linien zu fragen.
  ROUTING_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),

  // Swagger-Oberfläche unter /docs samt /openapi.json (app/docs.route.ts).
  // Aus heißt: beide Adressen antworten 404 wie jeder unbekannte Pfad.
  API_DOCS_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),

  // jobs/compare-with-legacy.ts — both optional; the job fails fast with a clear
  // message if either is missing rather than silently no-op-ing.
  LEGACY_API_BASE: z.string().url().optional(),
  NEW_API_BASE: z.string().url().optional(),

  // CORS (app/app.ts) — the frontend (oeffi-at/web) is a separately
  // hosted static site, so every real browser request to /v1/* is
  // cross-origin. Full origins (scheme + host), not bare hostnames like
  // MEDIA_ALLOWED_HOSTS above — Access-Control-Allow-Origin needs the
  // scheme. Local dev adds http://localhost:5173 via .env.
  //
  // Both the Unicode AND the Punycode form of the IDN domain are listed —
  // real browsers always serialize a non-ASCII hostname as Punycode in the
  // `Origin` header (`https://wien.xn--ffi-rna.at`), never as the Unicode
  // form. Hono's cors() middleware does an exact string match (see
  // node_modules/hono/dist/middleware/cors/index.js), so without the
  // Punycode form here, every real browser request was silently blocked
  // client-side (confirmed live regression — legacy's PHP allowlist
  // explicitly covered both forms, lost when this was ported).
  ALLOWED_ORIGINS: commaSeparatedList('https://wien.öffi.at,https://wien.xn--ffi-rna.at'),

  // Disruption feeds (GET /v1/feeds/*, ADR-0036). PUBLIC_SITE_URL is the
  // frontend origin each entry links to (`/stoerung/{id}/`) — Punycode by
  // default so the feed stays plain ASCII for every reader. PUBLIC_API_URL
  // is this API's own public origin for the feed's `rel="self"` link and
  // absolute media URLs. It defaults to the live origin as well: derived
  // from the request URL it would be `http://…` behind a proxy that does
  // not pass the public scheme through.
  PUBLIC_SITE_URL: z.string().url().default('https://wien.xn--ffi-rna.at'),
  PUBLIC_API_URL: z.string().url().default('https://api-next.xn--ffi-rna.at'),

  // Wie oft der laufende API-Prozess selbst prüft, ob er die Datenbank
  // noch erreicht (app/health-watchdog.ts). Gemeldet werden nur
  // Zustandswechsel. `0` schaltet die Prüfung ab; ohne gesetztes
  // NOTIFY_TRANSPORT läuft sie ohnehin nicht.
  HEALTH_CHECK_INTERVAL_MS: z.coerce.number().int().min(0).default(300_000),

  // Ablageort für den dateibasierten Cooldown der "Datenbank nicht
  // erreichbar"-Meldung (platform/notifications/file-cooldown.ts). Nur für
  // diesen einen Fall nötig: der reguläre Cooldown steht in der Datenbank,
  // die dann ja gerade fehlt. Standardmäßig neben dem Medienspeicher.
  NOTIFY_STATE_DIR: z.string().min(1).default('./var'),

  // ── Optionaler Redis-Cache (platform/cache/, ADR-0021) ──────────────
  //
  // Ohne REDIS_URL ist der Cache ein No-Op und die API verhält sich exakt
  // wie vorher — Redis ist bewusst keine *Voraussetzung*
  // (docs/PROJECT_GUIDE.md §4, ADR-0021).
  //
  // Zwei Formen: `redis://localhost:6379` oder ein Unix-Socket
  // (`unix:/pfad/zu/redis.sock`), siehe platform/cache/redis-url.ts.
  //
  // Die Instanz kann mit anderen Anwendungen geteilt sein. Deshalb
  // ein eigener DB-Index und ein eigener Key-Präfix, und deshalb sind
  // sowohl die TTLs als auch die maximale Wertgröße bewusst begrenzt.
  //
  // Ein leerer Wert zählt ausdrücklich als "nicht gesetzt", nicht als
  // Konfigurationsfehler: GitHub Actions kann eine auf Job-Ebene gesetzte
  // Variable für einen einzelnen Schritt nur durch Überschreiben mit dem
  // leeren String neutralisieren (genau so prüft ci.yml den Lauf *ohne*
  // Cache), und ein `REDIS_URL=` in einer .env darf den Prozessstart nicht
  // verhindern. Dieselbe Haltung wie bei NOTIFY_TRANSPORT
  // (platform/notifications/mail-config.ts).
  REDIS_URL: z
    .string()
    .optional()
    .transform((value) => {
      const trimmed = value?.trim()
      return trimmed ? trimmed : undefined
    }),
  REDIS_DATABASE: z.coerce.number().int().min(0).default(0),
  REDIS_KEY_PREFIX: z.string().default('oeffi:'),

  // Hartes Zeitlimit je Redis-Kommando. Lieber ohne Cache antworten als
  // wegen ihm langsamer zu werden — über einen Unix-Socket liegt eine
  // normale Antwort im Bereich von Bruchteilen einer Millisekunde.
  CACHE_COMMAND_TIMEOUT_MS: z.coerce.number().int().positive().default(100),
  // Basis-URL des laufenden API-Prozesses (z. B. http://127.0.0.1:3000), die
  // der Importjob nach dem Invalidieren anfragt, um den Cache der Startseite
  // aufzuwärmen (platform/cache/warm-up.ts). Ohne Wert oder ohne REDIS_URL
  // passiert nichts.
  CACHE_WARMUP_URL: z.string().url().optional(),
  // Größere Antworten werden nicht abgelegt (GET /v1/map hat sein eigenes,
  // höheres Limit, weil es komprimiert gespeichert wird).
  CACHE_MAX_VALUE_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(2 * 1024 * 1024),
  CACHE_MAX_MAP_VALUE_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(8 * 1024 * 1024),

  // TTLs je Endpunkt-Familie. Sie sind absichtlich kurz: setzt jemand
  // REDIS_URL nur beim API-Prozess und nicht bei den Importen
  // — oder umgekehrt —, invalidiert niemand, und
  // dann ist die TTL die einzige Obergrenze für die Veraltung. Jeder Wert
  // `0` schaltet genau diese Familie ab.
  CACHE_TTL_CONTEXT_SECONDS: z.coerce.number().int().min(0).default(10),
  CACHE_TTL_DISRUPTIONS_SECONDS: z.coerce.number().int().min(0).default(30),
  CACHE_TTL_REFERENCE_SECONDS: z.coerce.number().int().min(0).default(300),
  CACHE_TTL_MAP_SECONDS: z.coerce.number().int().min(0).default(86_400),
  // Live-Abfahrten. ADR-0013 hielt "never cached" fest; der Nachtrag dort
  // begründet die 15 Sekunden (Wiener Linien aktualisiert etwa alle 30 s).
  CACHE_TTL_MONITOR_DEPARTURES_SECONDS: z.coerce.number().int().min(0).default(15),

  // ── Maschinelle Übersetzung DE → EN (ADR-0034) ──────────────────────
  //
  // Bewusst nur rohe, optionale Strings: ausgewertet werden sie
  // ausschließlich von platform/config/translation-config.ts, das nie
  // wirft. Ein Tippfehler hier deaktiviert nur die Übersetzung und darf
  // weder den API-Start noch die Importe verhindern — Übersetzung ist
  // optionales Enrichment, keine Voraussetzung. Der API-Prozess braucht
  // keinen dieser Werte (er liefert gespeicherte Übersetzungen immer aus);
  // nur der Importjob braucht sie.
  TRANSLATION_ENABLED: z.string().optional(),
  TRANSLATION_PROVIDER: z.string().optional(),
  TRANSLATION_TARGET_LANGUAGE: z.string().optional(),
  AZURE_TRANSLATOR_KEY: z.string().optional(),
  AZURE_TRANSLATOR_REGION: z.string().optional(),
  AZURE_TRANSLATOR_ENDPOINT: z.string().optional(),
  TRANSLATION_BATCH_SIZE: z.string().optional(),
  TRANSLATION_MAX_CHARS_PER_RUN: z.string().optional(),
  TRANSLATION_MAX_CHARS_PER_DAY: z.string().optional(),
  TRANSLATION_TIMEOUT_MS: z.string().optional(),
  TRANSLATION_POLICY_VERSION: z.string().optional(),
  TRANSLATION_HISTORY_LOOKBACK_DAYS: z.string().optional(),

  // Single addresses and/or CIDR ranges whose X-Forwarded-For/X-Real-IP
  // headers may be believed (platform/security/client-ip.ts). Set this to
  // the reverse proxy's actual address; the default covers the loopback/private ranges an internal
  // proxy would use. The default lives with the code that applies it
  // rather than being restated here, so the two cannot drift apart.
  TRUSTED_PROXY_IPS: commaSeparatedList(DEFAULT_TRUSTED_PROXY_IPS.join(',')),
})

export type Config = z.infer<typeof envSchema>

/**
 * Fails fast with a readable Zod error instead of letting the app start
 * half-configured.
 */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const result = envSchema.safeParse(source)
  if (!result.success) {
    throw new Error(
      `Invalid configuration:\n${result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n')}`,
    )
  }
  return result.data
}

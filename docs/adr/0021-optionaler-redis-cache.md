# ADR-0021: Optionaler Redis-Cache — Opt-in, Namensraum-Versionierung, geteilte Instanz

- **Status**: Accepted
- **Datum**: 2026-09-06

## Nachtrag (2026-09-06): gezielte Invalidierung eines einzelnen Bestätigungs-Eintrags

Entscheidung 4 sowie der Punkt unter „Konsequenzen" zu `confirmation_count` hielten fest, dass eine Bestätigung den Störungs-Cache bewusst **nicht** invalidiert und bis zu 30 Sekunden veraltet ausgeliefert werden kann. Das ist ein Konsistenzproblem. Ein Namensraum-Bump (`bumpNamespace('disruptions')` bei jeder Bestätigung) hätte aber das eigentliche Ziel von Entscheidung 4 aufgehoben: gerade bei einem größeren Vorfall, bei dem viele Nutzer gleichzeitig bestätigen, würde ein Bump je Bestätigung den Cache exakt in dem Moment wirkungslos machen, in dem er am meisten bringt — jede der `N` gleichzeitigen Bestätigungen würde alle `disruptions`-Einträge alle anderen Clients neu erzeugen lassen.

Statt eines Namensraum-Bumps gibt es jetzt eine gezielte Einzel-Schlüssel-Löschung: `CacheClient.del(key)` (neue Methode neben den bestehenden, mit derselben `guard()`-Timeout-Behandlung und still degradierend bei einem Redis-Fehler) und darauf aufbauend `invalidateJson()` in `platform/cache/cached.ts`, die denselben Schlüssel auflöst, den `cachedJson`/`cachedGzipText` für dieselbe Anfrage verwendet hätten, und nur diesen einen löscht. `POST /v1/disruptions/{id}/confirmations` ruft das für `detail:<id>` im Namensraum `disruptions` auf — aber **nur**, wenn `!result.alreadyConfirmed`, also nur bei einer tatsächlich neu verbuchten Bestätigung, nicht bei einer vom Dedup-Fenster (ADR-0012) abgewiesenen. Damit trifft die Invalidierung genau den einen Eintrag, der wirklich veraltet ist, und lässt alle anderen (insbesondere die Listen-Einträge anderer Störungen) unberührt — bei `N` gleichzeitigen Bestätigungen derselben Störung dieselbe eine Löschung, kein Vervielfachen der Last.

Damit ist der Nebeneffekt aus Entscheidung 4 aufgehoben (`confirmation_count` ist jetzt nach einer Bestätigung sofort aktuell, nicht nur über die direkte Antwort des Schreibzugriffs), ohne das Kernargument der Entscheidung — kein Bump je Bestätigung — preiszugeben. Ein Integrationstest (`tests/integration/cache.integration.test.ts`, „shows a new confirmation immediately instead of the cached count") hält das fest: Abruf vor der Bestätigung liefert `confirmation_count: 0` aus dem warmen Cache, die Bestätigung selbst räumt genau diesen Eintrag weg, der nächste Abruf liefert `1` ohne Wartezeit.

## Kontext

Bis hierher gab es im gesamten Backend **keinen serverseitigen Response-Cache**. Jede Antwort entstand pro Request neu aus PostgreSQL:

- `GET /v1/map` ist mit Abstand die teuerste Antwort — PostGIS-`ST_Simplify` über die Liniengeometrien, `ST_AsGeoJSON` je Zeile, dazu ein `JSON.parse` je Feature in Node (siehe `modules/map/map-repository.ts`). Der ETag aus `map_state.revision` hilft nur wiederkehrenden Clients; ein kalter Client zahlt jedes Mal den vollen Preis.
- `GET /v1/context` wird vom Frontend **alle 30 Sekunden je offenem Tab** gepollt und macht dabei vier Abfragen plus einen SHA-256, ohne jeden Cache-Header.
- Die Stammdaten-Endpunkte (`/v1/categories`, `/v1/lines`, `/v1/line-types`, `/v1/operators`) liefern nahezu statische Daten und wurden trotzdem jedes Mal neu gelesen.

Der Rebuild-Plan hält dazu zwei Dinge fest, die zunächst wie ein Widerspruch aussehen: „große Antworten cachen und komprimieren" (Karten und Geodaten) und „**Redis darf nicht Voraussetzung der ersten Version sein**". Der zweite Satz verbietet eine _Voraussetzung_, nicht eine Möglichkeit — genau das ist der Spielraum, den diese Entscheidung nutzt.

## Entscheidungen

### 1. Opt-in mit vollständigem Rückfall, nicht Voraussetzung

Ohne gesetzte `REDIS_URL` liefert `createCacheClient()` einen **No-Op-Client** (`platform/cache/noop-cache.ts`): jede Leseoperation meldet „nichts da", jede Schreiboperation tut nichts, und jeder Aufrufer nimmt seinen bisherigen PostgreSQL-Pfad. Kein Aufrufer verzweigt selbst — das Verhalten steckt im Client, nicht in neun Routen.

Der Beweis dafür ist Teil der Testsuite und läuft in CI: `pnpm test:integration` wird **zweimal** ausgeführt, einmal mit leerem `REDIS_URL` und einmal mit gesetztem. Ohne Redis überspringen sich die Cache-Integrationstests, alle übrigen 109 laufen unverändert durch.

Das Legacy-System hatte dafür bereits ein Vorbild: seine Memcached-Anbindung war ebenso konfigurierbar und „degradierte graceful ohne Memcached-Extension". Diese Umsetzung wiederholt dieses Muster bewusst.

### 2. TCP und Unix-Socket

`REDIS_URL` akzeptiert `redis://host:port` und `unix:/pfad/zu/redis.sock`. Die Zerlegung sitzt in einer eigenen reinen Funktion (`platform/cache/redis-url.ts`) mit eigenem Unit-Test, weil die Socket-Form in der Entwicklungsumgebung üblicherweise nicht vorkommt.

### 3. Die Instanz kann geteilt sein

Der Cache darf nicht davon ausgehen, dass ihm die Redis-Instanz allein gehört. Daraus folgt:

- **eigener Key-Präfix** (`REDIS_KEY_PREFIX`, Default `oeffi:`) und **eigener DB-Index** (`REDIS_DATABASE`);
- **niemals `KEYS`, `SCAN` oder `FLUSHDB`** — weder als Suchmuster noch zum Aufräumen;
- **harte Größenobergrenze je Eintrag** (`CACHE_MAX_VALUE_BYTES`, für die Karte separat `CACHE_MAX_MAP_VALUE_BYTES`);
- **kurze TTLs** durchgehend.

Läuft die Instanz voll und scheitern Schreibzugriffe, arbeitet die API ohne Cache weiter.

### 4. Invalidierung über Namensraum-Versionen statt Suchmuster

Die Importe laufen als **eigene Prozesse**, nicht im API-Prozess. Ein Import muss also Einträge ungültig machen können, die ein anderer Prozess geschrieben hat — genau der Grund, warum ein prozessinterner Cache hier nichts gebracht hätte.

Statt Keys per Muster zu suchen trägt jeder Key die aktuelle Version seines Namensraums:

```
oeffi:v7:disruptions:list:<sha1(validierte Query)>
```

`bumpNamespace('disruptions')` ist ein einzelnes `INCR`. Alle alten Keys sind damit sofort unerreichbar und laufen still über ihre TTL aus — keine Suche, keine Löschschleife, konstante Kosten. Namensräume: `disruptions`, `reference`, `context`, `monitor`.

`GET /v1/map` braucht keinen: sein Key enthält bereits `map_state.revision`, ist also von selbst selbstinvalidierend. Dass diese Revision nur bei einem **erfolgreichen, nicht vom Deletion Guard blockierten** Import fortgeschrieben wird (`jobs/run-static-data-import.ts`), macht das sogar strenger als ein Bump es wäre.

Der Cache-Key für Listen entsteht aus dem bereits **validierten** Query-Objekt, nicht aus dem rohen Query-String: `?status=active&kind=elevator` und `?kind=elevator&status=active` sind dieselbe Anfrage und sollen sich einen Eintrag teilen, statt den Speicher mit Permutationen zu füllen.

### 5. Kurze TTLs als zweite Sicherung gegen einen realistischen Fehlbetrieb

API-Prozess und Importe können ihre Umgebungsvariablen aus verschiedenen Quellen beziehen. Ist `REDIS_URL` nur bei einem von beiden gesetzt, invalidiert niemand, ohne dass irgendetwas fehlschlägt.

Deshalb hat jede Familie zusätzlich eine kurze TTL (10 s Kontext, 30 s Störungen, 5 min Stammdaten, 15 s Live-Abfahrten). Auch ganz ohne Invalidierung ist die Veraltung damit nach oben begrenzt.

### 6. Die Karte wird komprimiert und als fertiger Text abgelegt

`cachedGzipText()` legt die Map-Antwort gzip-komprimiert (base64-kodiert) ab und gibt bei einem Treffer den **serialisierten JSON-Text** zurück, den die Route direkt als Body ausliefert. Zwei Gründe:

- Ein Treffer spart damit nicht nur die beiden PostGIS-Abfragen, sondern auch das erneute `JSON.stringify` über eine mehrere MB große Struktur.
- Unkomprimiert wäre die Antwort auf einer geteilten Instanz mit begrenztem Speicher nicht vertretbar; gzip drückt sie um etwa das Achtfache.

Base64 statt roher Bytes, weil die Cache-Schnittstelle bewusst rein textbasiert ist — der Aufschlag von einem Drittel fällt gegenüber dem Kompressionsgewinn nicht ins Gewicht, und es hält den Client frei von node-redis' Typ-Mapping-Generics.

### 7. `server_time` wird nie mitgecacht

`GET /v1/context` liefert `server_time`. Käme es aus dem Cache, stünde die Uhr für die Dauer der TTL still. Der Wert wird deshalb beim Ausliefern immer neu gesetzt; gecacht wird nur der Rest der Antwort. Ein Integrationstest hält genau das fest.

### 8. Kein Caching negativer Antworten

Gecacht werden nur Treffer. Eine 404, der 301-Weiterleitungspfad für alte numerische Legacy-IDs (ADR-0007) und ein fehlgeschlagener Abruf gegen die Wiener-Linien-Live-API bleiben ungecacht — sonst hielte ein Negativeintrag eine gerade erst importierte Störung künstlich unsichtbar, bzw. eine kurze Störung beim Anbieter länger als nötig fest.

Beim Live-Abruf ergibt sich das von selbst, weil der Fehlschlag als `AppError` geworfen wird und `cachedJson` nie zum Ablegen kommt. Bei `GET /v1/disruptions/{id}` reichte das nicht: `null` ist ein gültiger Wert, der ohne Weiteres als `"null"` im Cache landet. Dafür gibt es `CacheSpec.shouldCache` — ein Prädikat über den _erzeugten_ Wert, das die Route auf `value !== null` setzt. Ein Integrationstest prüft den Ablauf über die echte Route: 404 abfragen, Störung anlegen, erneut abfragen — die zweite Antwort muss ohne Namensraum-Bump und ohne Wartezeit 200 sein.

## Konsequenzen

Gemessen mit dem vorhandenen `pnpm loadtest` gegen ein echtes lokales PostgreSQL/PostGIS mit synthetischen Daten (300 Störungen, 4.000 Haltestellen, 200 Liniengeometrien, ~700 kB Map-Antwort; 60 Anfragen bei Nebenläufigkeit 10):

| Pfad                                         | ohne Cache p50/p95 | mit warmem Cache p50/p95 |
| -------------------------------------------- | ------------------ | ------------------------ |
| `/v1/disruptions?status=active&per_page=100` | 58 / 100 ms        | 35 / 60 ms               |
| `/v1/map`                                    | 175 / 196 ms       | 83 / 94 ms               |

Diese Zahlen sind eine lokale Messung, keine Produktionsaussage (dieselbe Einschränkung, die `jobs/run-loadtest.ts` bereits für sich selbst dokumentiert) — die Größenordnung ist die Aussage, nicht der einzelne Wert.

**Ehrlicher Gegenbefund:** bei **kaltem** Cache ist p95 kurzzeitig schlechter als ohne Cache. Es gibt bewusst keine Stampede-Sperre: verfehlen zehn nebenläufige Anfragen gleichzeitig, erzeugt jede den Wert für sich, bei der Karte zusätzlich mit Kompressionsaufwand. Das ist verkraftbar, weil die Last dabei **genau dem heutigen Zustand ohne Cache entspricht** — es ist kein neuer Lastfall, nur kein Gewinn in genau diesem Moment. Eine Sperre wurde erwogen und verworfen (siehe Alternativen).

Weiter:

- Zwei Aussagen im Code wurden durch diese Änderung faktisch falsch und sind korrigiert: `platform/security/rate-limiter.ts`s Docblock und `platform/security/README.md` behaupteten beide „no Redis or similar shared store exists anywhere in this codebase".
- Neue Laufzeitabhängigkeit: `redis` (node-redis v6).
- `docker-compose.yml` und die CI bekommen einen Redis-Dienst — in CI ausdrücklich zusätzlich zum Lauf _ohne_ ihn.
- Ein Bestätigungs-Schreibzugriff (`POST /v1/disruptions/{id}/confirmations`) invalidiert seit dem Nachtrag oben gezielt den einen betroffenen Detail-Eintrag (`del`/`invalidateJson`, nicht `bumpNamespace`) — bewusst kein Bump je Bestätigung, der den Cache unter Last (viele gleichzeitige Bestätigungen bei einem größeren Vorfall) praktisch wirkungslos machen würde.

## Alternativen

- **`ioredis` statt `redis`**: funktional gleichwertig und ebenfalls socket-fähig, aber schwerer zur Laufzeit. Geringer Speicherbedarf ist eine Vorgabe des Projekts; node-redis ist der offizielle Client und bringt seine TypeScript-Typen selbst mit (kein `@types/*`).
- **Prozessinterner Cache (LRU-Map) statt Redis**: löst das eigentliche Problem nicht — die Importe laufen in _anderen_ Prozessen und könnten einen solchen Cache nie invalidieren; er wäre bis zum nächsten Neustart veraltet.
- **Stampede-Sperre / Single-Flight**: verworfen. Sie bräuchte eine verteilte Sperre samt Ablauf- und Wartelogik auf einer Instanz, deren Speicherverhalten wir nicht kontrollieren, und der Gewinn beschränkt sich auf den ersten Moment nach einem Ablauf — einen Lastfall, den das System heute ohnehin dauerhaft aushält.
- **Redis für das Bestätigungs-Dedup** (ADR-0012s zweite Schutzschicht): verworfen. Es ist die maßgebliche Grundlage für `confirmation_count`, und ein Store, dessen Einträge bei Neustart oder Speicherdruck verschwinden können, würde dann doppelt zählen. Eine vorgelagerte Redis-Prüfung wurde erwogen — sie spart nur das `INSERT`, nicht die Abfrage des Zählers, den die Antwort ohnehin braucht.
- **Redis-Locks statt PostgreSQL-Advisory-Locks für die Importe**: verworfen, kein Mehrwert. Die Advisory-Locks hängen am selben Transaktionskontext wie die Daten, die sie schützen; eine zweite, unabhängig ausfallende Sperrschicht wäre ein Rückschritt.
- **Cache-Aside per HTTP-Header (`Cache-Control` allein, ohne eigenen Store)**: schon vorhanden und bleibt — hilft aber nur wiederkehrenden Clients und nicht dem ersten Abruf, und die API steht hinter keinem eigenen CDN.

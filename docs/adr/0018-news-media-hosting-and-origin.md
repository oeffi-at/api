# ADR-0018: News-Medien — Host-Allowlist, Origin-Grenze, Aufräumen

- **Status**: Accepted
- **Datum**: 2026-08-30

## Kontext

Auslöser war eine konkrete Meldung:
`s1-s2-s3-s4-s7-bauarbeiten-s-bahn-stammstrecke-phase-1-2026-06` sollte auf
`/stoerung/…` zwei „Skizze"-Grafiken zeigen, zeigte aber keine.

Ursache war eine Kette aus drei unabhängigen Defekten, von denen jeder für sich das Bild
unsichtbar macht:

1. Wiener Linien hostet seine `newsList`-Grafiken nicht mehr auf `wienerlinien.at`, sondern auf
   `stwlciptstruct828prod.blob.core.windows.net` (Azure Blob Storage) — verifiziert live
   2026-08-30, jedes `<img src>` im aktuellen Feed zeigt dorthin. `MEDIA_ALLOWED_HOSTS`
   (`platform/config/env.ts`) war die unverändert aus dem Legacy portierte Liste
   (`wienerlinien.at`, `unsereoebb.at` + www-Varianten) — der neue Host fehlte. `safeFetch`
   verweigerte jeden Download, `mirrorExternalImages` ließ das `src` unverändert,
   `platform/security/html-sanitizer.ts` verwarf es anschließend, weil weder relativ noch in der
   Allowlist. Gespeichert und ausgeliefert wurde `<img alt="" />` — 24 der damals 122
   `newsList`-Einträge betroffen. Dieser Host-Wechsel war bislang komplett unbeobachtet
   geblieben: `mirrorExternalImages` gab fehlgeschlagene Downloads nirgends zurück, es gab kein
   Logging dafür.
2. `MEDIA_URL_PREFIX` ist relativ (`/v1/media/`) — der Browser löst das gegen die
   Frontend-Origin auf, nicht die API-Origin, wo die Datei liegt.
3. `oeffi/svelte.config.js`s CSP (`img-src: ['self', 'data:']`) verbot Bilder von der
   API-Origin ohnehin.

Ein vierter, verwandter Befund kam bei der Analyse hinzu: `deleteMediaFiles()`
(`platform/media/media-store.ts`) — der Port von legacys `delete_news_media()`-Self-Pruning —
war implementiert und unit-getestet, aber nirgends im Produktivcode verdrahtet. Da
`disruption_media` zwar `ON DELETE CASCADE` auf `disruptions(id)` hat, der Import Störungen aber
nie hart löscht (nur `status='deleted'` setzt), griff diese Kaskade im Normalbetrieb nie.
Unbemerkt, weil bislang noch nie ein Bild gespiegelt worden war (0 Zeilen in
`disruption_media`, kein `var/media`-Verzeichnis) — ab dem ersten erfolgreichen Mirror hätte
das Verzeichnis unbegrenzt wachsen können.

## Entscheidung

### 1. Exakter Azure-Blob-Hostname, kein Wildcard

`stwlciptstruct828prod.blob.core.windows.net` wird `MEDIA_ALLOWED_HOSTS`s Default hinzugefügt —
bewusst der exakte Hostname, kein `*.blob.core.windows.net`-Wildcard. Letzteres wäre die
gesamte gemeinsam genutzte Azure-Blob-Mandantenschaft und würde diese Allowlist zu einem
offenen SSRF-/Hotlink-Relay für fremde Tenants machen. Über `MEDIA_ALLOWED_HOSTS` bleibt die
Liste zusätzlich per Env überschreibbar, falls WL den Host erneut wechselt.

Ein Redirector-Host (`eur04.safelinks.protection.outlook.com`, im selben Feed für eine einzelne
Grafik beobachtet) wird bewusst **nicht** aufgelöst — ein Redirector gehört fachlich nicht in
eine SSRF-Allowlist; das eine betroffene Bild bleibt ohne `src`.

### 2. `MEDIA_URL_PREFIX` bleibt relativ, das Frontend schreibt auf die API-Origin um

Verworfen: `MEDIA_URL_PREFIX` in Produktion auf eine absolute URL setzen. Das würde
Domain-Abhängigkeit dauerhaft in gespeichertes `description_html` einbrennen — ein künftiger
API-Domainwechsel bräuchte dann einen Daten-Rewrite alter Zeilen. Stattdessen bleibt der Präfix
relativ, und `oeffi/src/lib/sanitize.ts`s bereits vorhandener DOMPurify-Hook (der die absolute
URL ohnehin schon für die Origin-Prüfung berechnet) schreibt sie zusätzlich zurück
(`data.attrValue = url.href`) — nur nachdem die Origin-Prüfung bestanden hat, dieselbe
Sicherheitsentscheidung wie zuvor.

### 3. CSP `img-src` um die API-Origin erweitert

`oeffi/svelte.config.js`s `img-src` folgt jetzt demselben Muster wie das bereits vorhandene
`connect-src`: `apiOrigin ? ['self', 'data:', apiOrigin] : ['self', 'data:']`.

### 4. Fehlgeschlagene Spiegelungen werden geloggt

`mirrorExternalImages` (`modules/disruptions/media-mirroring.ts`) gibt zusätzlich zu
`downloaded` ein `failed: string[]` zurück; der Import-Job loggt das als `warn`. Ein
WL-Host-Wechsel wie dieser soll künftig in den Logs sichtbar sein, statt Monate unbemerkt zu
bleiben.

### 5. Self-Pruning verdrahtet — an Referenzierung gekoppelt, nicht an Störungsstatus

Bewusst **nicht** beim Beenden einer Störung löschen: Die Detailseite bleibt für beendete
Meldungen dauerhaft erreichbar (Archiv, Sitemap, `NewsArticle`-JSON-LD) — ein dort ins Leere
zeigendes `<img src>` wäre schlechter als eine ~470-KB-Datei (Durchschnittsgröße im aktuellen
Feed).

`pruneOrphanedMedia()` (`disruptions-repository.ts`) läuft stattdessen nach jedem erfolgreichen
News-Import in zwei Stufen:

1. **DB-Waisen**: `disruption_media`-Zeilen, deren Dateiname nicht mehr im
   `description_html` der zugehörigen Störung vorkommt (WL tauscht die Grafik in einem Update).
2. **Platten-Waisen**: Dateien ohne jede `disruption_media`-Zeile (z. B. von
   `consolidateDuplicateDisruptions`s hartem Löschen zurückgelassen, das die Zeile per Kaskade
   entfernt, aber nicht die Datei).

**Schutz gegen Totallöschung**: Stufe 2 läuft nur, wenn `disruption_media` überhaupt Zeilen
hat. Ein leerer oder halb migrierter Zustand ist sonst nicht von „nichts gespiegelt" zu
unterscheiden — dieselbe Fehlerklasse, gegen die `isDeletionSafe()`
(`domain/deletion-guard.ts`) an anderer Stelle in diesem Modul schützt.

### 6. Einmaliges Backfill statt Re-Import

Für die zum Zeitpunkt des Fixes bereits mit kaputtem `<img alt="" />` gespeicherten Zeilen:
verworfen, sie einfach über den nächsten regulären Import reparieren zu lassen — `content_hash`
deckt `description_html` ab, ein Re-Import hätte pro betroffener Zeile einen textgleichen
„Update"-Eintrag in `disruption_versions` erzeugt und `last_changed_at` verschoben, obwohl
inhaltlich nichts Redaktionelles passiert ist. Stattdessen `backfillNewsMedia()` +
`pnpm db:backfill-news-media` (Aufbau wie `cli/reclassify-disruptions.ts`: Dry-Run per
Default, `--force` committet): matcht nur Zeilen, bei denen Titel, Klartext-Beschreibung,
Status und alle drei Zeitfelder exakt mit dem neu abgerufenen Feed übereinstimmen — einzig
`description_html` darf abweichen. Schreibt `description_html` + `content_hash` direkt, ohne
`disruption_versions` oder `last_changed_at` anzufassen.

## Konsequenzen

- Positiv: Skizzen werden lokal gespiegelt, über `GET /v1/media/{file}` ausgeliefert und im
  Frontend dargestellt; verwaiste Dateien räumen sich selbst auf, ohne archivierte Detailseiten
  zu beschädigen.
- Negativ: Ein künftiger erneuter Host-Wechsel durch Wiener Linien bleibt grundsätzlich
  möglich — jetzt aber durch das neue `warn`-Logging (Punkt 4) sichtbar, statt wieder
  monatelang unbemerkt zu bleiben.
- Real verifiziert (2026-08-30): `pnpm job:import:wiener-linien-news` gegen den echten
  Live-Feed spiegelte 30 Grafiken (`disruption_media`, `var/media/`); genau eine blieb ohne
  `src` (der erwartete Safelinks-Redirector-Fall). `pnpm db:backfill-news-media` lief
  Dry-Run und `--force` gegen dieselbe reale Datenbank ohne Änderung an
  `disruption_versions`. Im Frontend (`pnpm dev`, echter Chromium via Playwright) laden beide
  Skizzen der eingangs gemeldeten Störung erfolgreich (`naturalWidth: 2000`), keine
  CSP-Verletzung, keine fehlgeschlagenen Requests.

## Alternativen

- **`*.blob.core.windows.net`-Wildcard statt exaktem Hostnamen**: verworfen — offener
  SSRF-/Hotlink-Kanal in eine fremde, geteilte Azure-Mandantenschaft (siehe Punkt 1).
- **`MEDIA_URL_PREFIX` absolut in Produktion**: verworfen — brennt Domain-Abhängigkeit in
  gespeichertes HTML ein (siehe Punkt 2).
- **Medien beim Beenden einer Störung löschen**: verworfen — würde archivierte, dauerhaft
  verlinkte Detailseiten mit kaputten Bildern zurücklassen (siehe Punkt 5).
- **Aufbewahrungsfrist nach Beendigung** (Medien N Tage nach `status='deleted'` löschen,
  danach auch `<img src>` aus `description_html` entfernen): verworfen für diese erste
  Umsetzung — zusätzlicher Zustand (wann beendet?) für einen Spareffekt, der bei ~470 KB/Bild
  nicht dringend ist; überdenkenswert, falls das Medienvolumen künftig deutlich wächst.
- **Kaputte Zeilen per regulärem Re-Import statt eigenem Backfill reparieren**: verworfen —
  hätte für jede betroffene Zeile einen textgleichen „Update"-Verlaufseintrag erzeugt und
  `last_changed_at` grundlos verschoben (siehe Punkt 6).

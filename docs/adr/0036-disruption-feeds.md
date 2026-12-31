# ADR-0036: Öffentliche Störungs-Feeds (RSS 2.0 und Atom)

- **Status**: Accepted
- **Datum**: 2026-09-27
- **Bezug**: Issue #39, [ADR-0005](./0005-unified-disruptions-endpoint.md), [ADR-0007](./0007-public-disruption-identity.md), [ADR-0032](./0032-description-changed-at.md), [ADR-0034](./0034-machine-translation-enrichment.md), [ADR-0035](./0035-disruption-lifecycle-member-state.md)

## Kontext

Laufende Störungen sollen sich in Feedreadern wie Feedly abonnieren lassen (Issue #39). Das Legacy-System hatte ein RSS-2.0-Template (`templates/disruptions_rss.php`). Ob es je öffentlich erreichbar war, ist offen. Die v1-API lieferte bisher nur JSON.

## Entscheidung

### Endpunkte

- `GET /v1/feeds/disruptions.rss` liefert RSS 2.0 (`application/rss+xml`).
- `GET /v1/feeds/disruptions.atom` liefert Atom 1.0 (`application/atom+xml`).

Beide Endpunkte rendern dieselben Einträge. Optionale Filter sind `provider`, `operator` und `line_ids`, mit derselben Bedeutung und Validierung wie in `GET /v1/disruptions`. So sind abonnierbare Teilfeeds möglich, etwa für eine einzelne Linie.

### Auswahl: nur jetzt laufende Störungen

Ein Feedreader zeigt jeden Eintrag als Neuigkeit. Er soll daher nur Störungen enthalten, die tatsächlich gerade wirken. Die Auswahl geht über den Lifecycle aus ADR-0035 hinaus:

- `status = active` und `lifecycle = current` (ADR-0035). Ist eine Störung beendet, verschwindet sie aus dem Feed.
- Nur bereits begonnene Störungen: `start_time <= now` oder ein unbekannter Start. Angekündigte Störungen erscheinen erst mit ihrem Beginn.
- Keine Aufzugsstörungen. Ihr `start_time` ist ein Reparaturfenster, nicht der Ausfallbeginn.
- Keine News (`is_news`).
- Bauarbeiten, die bereits begonnen haben, laufen und sind deshalb enthalten.
- Die ÖBB-Sichtbarkeit (`OEBB_ENABLED`) gilt wie bei allen Störungsendpunkten.
- Höchstens 100 Einträge, sortiert wie die Liste.

### Einträge

- **ID/GUID und Link** zeigen auf die Detailseite im Frontend: `{PUBLIC_SITE_URL}/stoerung/{public_id}/`. Die `public_id` ist stabil (ADR-0007), deshalb erscheint ein Eintrag im Reader nie doppelt.
- **Titel** folgt dem Legacy-Format: `"{Linien}: [{Kategorie}] {Titel}"`.
- **Inhalt** ist `description_html`. Relative Medien-URLs werden absolut gemacht, darunter stehen die betroffenen Linien und Stationen. Das HTML wird entity-escaped ausgegeben (RSS `description`, Atom `type="html"`), nicht als CDATA, weil Escaping keinen `]]>`-Sonderfall hat.
- **Veröffentlicht** ist `start_time`, ersatzweise `first_seen_at`.
- **Aktualisiert** ist `description_changed_at` (ADR-0032), ersatzweise `first_seen_at`. Bewusst nicht `last_changed_at`: Es wandert auch bei einer reinen End-/Wiederaufnahmezeit-Auffrischung etwa alle 5 Minuten und würde Einträge im Reader ständig wieder als ungelesen markieren.
- **Feed-Zeitstempel** (`lastBuildDate` bzw. Atom `updated`) ist der späteste Eintrag. Ein leerer Atom-Feed trägt die Unix-Epoche. Die Ausgabe hängt damit nie von der Uhr ab, und dieselben Daten ergeben dieselben Bytes.
- **Sprache** ist nur Deutsch. Die JSON-API kennt kein `lang` (ADR-0034), und ein englischer Feed wäre ein eigener Auftrag.

### Caching

- Der fertige Feedtext liegt im Redis-Namensraum `disruptions`, den jeder Import ohnehin invalidiert (ADR-0021). Ohne Redis wird er je Anfrage neu erzeugt.
- Ein starkes ETag über die Bytes: `If-None-Match` beantwortet ein unveränderter Feed mit 304.
- `Cache-Control: public, max-age=60`. Es gibt kein Rate-Limit, wie bei der Liste.

### Konfiguration

- `PUBLIC_SITE_URL` (Default `https://wien.xn--ffi-rna.at`) ist die Basis der Eintrags-Links. Die Punycode-Form hält den Feed rein ASCII.
- `PUBLIC_API_URL` (optional) ist die öffentliche API-Origin für `rel="self"` und absolute Medien-URLs. Ohne Wert kommt sie aus der Request-URL. Das stimmt nur, wenn ein vorgelagerter Proxy Host und Schema durchreicht. Nachtrag 2026-12-10: Reicht der Proxy das Schema nicht durch, begann der Link mit `http://`; deshalb hat die Variable jetzt den Default `https://api-next.xn--ffi-rna.at`; die Ableitung aus der Request-URL gilt nur noch dort, wo die App ohne Konfiguration gebaut wird (Tests).

## Konsequenzen

- Der öffentliche Vertrag wächst additiv um zwei Endpunkte. `openapi/openapi.json` beschreibt sie mit XML-Content-Types.
- `listDisruptions` hat drei interne Filter mehr (`startedBy`, `excludeKinds`, `excludeNews`). Sie sind nicht Teil des öffentlichen Listen-Query-Schemas.
- Die Einbindung im Frontend (`<link rel="alternate" type="application/rss+xml">`, sichtbarer Abo-Link) ist ein eigener Auftrag in `oeffi-at/web`.

# ADR-0020: Strikte Query-Parameter-Validierung und einheitliches Fehler-Envelope

- **Status**: Accepted
- **Datum**: 2026-09-06 (letzter offener Punkt geschlossen: 2026-09-18)

## Kontext

Ein Code-Review hat zwei zusammenhängende Abweichungen zwischen dem dokumentierten und dem tatsächlichen Verhalten von `GET /v1/disruptions` aufgedeckt.

**1. Ungültige Filterwerte wurden still verworfen.** `parseLineIds()` filterte nicht-ganzzahlige Elemente lediglich aus der Liste:

- `line_ids=12,abc` wurde zu „Linie 12" — der Tippfehler blieb unbemerkt und die Antwort sah plausibel aus.
- `line_ids=abc` ließ überhaupt keine gültige ID übrig, die Funktion lieferte `undefined`, und `undefined` bedeutet an dieser Stelle **kein Filter** — die API antwortete mit potenziell sämtlichen Störungen. Ein Client, der nach genau einer Linie fragt, bekam so das Gegenteil dessen, was er wollte, mit Status 200.

Beides widerspricht der in der Route deklarierten `400 Invalid query parameters`-Semantik.

`parseIsoDate()` warf zwar einen Fehler, prüfte aber nur `new Date(value)` auf `NaN`. Der JS-Parser akzeptiert weit mehr als ISO 8601: `2026` wird zum 1. Januar, `2026-02-31` rollt stillschweigend auf den 3. März weiter. Die Fehlermeldung („must be a valid ISO 8601 date") behauptete eine Strenge, die nicht existierte.

**2. Zod-Fehler umgingen das Fehler-Envelope.** Auf dem Router war kein `defaultHook` gesetzt. Schlug die Schema-Validierung fehl — `per_page=999`, `page=abc`, `status=bogus` —, antwortete `@hono/zod-openapi` mit seiner eigenen Rohform `{success:false, error:<ZodError>}`, an `app/error-handler.ts` vorbei. Die Route dokumentiert für 400 aber `errorEnvelopeSchema`. Genau die Parameter, die ein Client am ehesten falsch setzt, lieferten also eine Form, die in keinem Vertrag steht und die ein generischer Fehlerhandler im Frontend nicht erkennt.

## Entscheidungen

### 1. Validierung gehört ins Schema, nicht hinter den Handler

`line_ids`, `from` und `to` werden über `.transform()` im `listQuerySchema` geprüft und gleich in ihre Zielform (`number[]` bzw. `Date`) überführt, statt über handgeschriebene Parser im Handler. Damit läuft ihre Ablehnung durch denselben Pfad wie jede andere Schema-Verletzung, und der Handler bekommt nur noch fertige, geprüfte Werte.

Fehlend oder leer bleibt weiterhin „kein Filter" — das ist der unveränderte, sinnvolle Fall. Ungültig ist jetzt `400`.

### 2. Ein einziges ungültiges Element lehnt die Anfrage ab

Bei `line_ids` gilt jedes Element: nur positive Ganzzahlen, höchstens 100 davon (die Obergrenze verhindert, dass ein pathologischer Filter unbegrenzt in eine `IN`-Liste wandert). Verworfen wurde die mildere Variante, ungültige Elemente weiter zu ignorieren und nur den Fall „gar nichts Gültiges übrig" abzulehnen: Sie hätte den unauffälligeren der beiden Fehler (`12,abc`) bestehen lassen, und gerade der ist für einen Client am schwersten zu bemerken.

### 3. Zeitangaben: Datum **oder** Datum mit Uhrzeit

Akzeptiert werden `YYYY-MM-DD` und vollständiges RFC 3339 mit `Z` oder Offset; alles andere wird abgelehnt. Die Kalendergültigkeit wird zusätzlich geprüft, da `Date` einen unmöglichen Tag stillschweigend weiterrollt.

Nur RFC 3339 zu akzeptieren — also exakt das, was Fehlermeldung und OpenAPI-Beispiel bisher behaupteten — wurde erwogen und verworfen: Ein reiner Datumsfilter ist für eine Archivansicht die natürliche Eingabe, und das Frontend (`oeffi-at/web`, eigenes Repository) konnte in dieser Aufgabe nicht eingesehen werden. Die gewählte Form ist streng genug, um jeden der oben genannten Fälle abzuweisen, ohne einen plausiblen Client zu brechen.

### 4. `defaultHook` auf dem v1-Router

Jede fehlgeschlagene Request-Validierung wird in einen `AppError` überführt und damit durch `app/error-handler.ts` in das dokumentierte Envelope gerendert. Die Zod-Issues gehen als `details` mit (Pfad + Meldung), was einem Client sagt, _welcher_ Parameter falsch ist.

Der Code ist `invalid_query` für Query-Parameter — der einzige, den die Routen bisher dokumentieren — und `invalid_request` für die übrigen Validierungsziele (Pfad-Parameter, Body). Letzterer tritt in der heutigen API praktisch nicht auf (alle Pfad-Parameter sind freie Strings), ist aber definiert, statt einen Query-Code auf etwas zu kleben, das keiner ist.

## Konsequenzen

- Positiv: Das dokumentierte 400-Verhalten stimmt jetzt für **alle** Parameter, nicht nur für die zwei handgeprüften.
- Positiv: Ein Client-Fehler wird sichtbar, statt als unauffällig falsches Ergebnis durchzugehen — der eigentliche Schaden des alten Verhaltens.
- Negativ, bewusst: eine Breaking Change gegenüber bisher tolerierten Eingaben. `line_ids=12,abc` und `line_ids=abc` antworteten mit 200 und tun das nicht mehr. Ein Client, der sich (versehentlich) darauf verlassen hat, sieht jetzt einen Fehler — was der Sinn der Änderung ist.
- Neutral: Das OpenAPI-Dokument bleibt für diese Parameter bei `type: string`; die `.transform()`-Zielform erscheint nicht im Vertrag, nur die Beschreibungen wurden präzisiert.
- Geschlossen (2026-09-18): `lines.route.ts`, `categories.route.ts`, `editorial-notices.route.ts` und `monitor.route.ts`s `searchRoute` dokumentieren jetzt ebenfalls eine `400`-Antwort mit `errorEnvelopeSchema`, additiv und ohne Verhaltensänderung (der `defaultHook` deckte sie bereits zur Laufzeit ab).

## Alternativen

- **Nur die Dokumentation an das tolerante Verhalten angleichen**: verworfen — dokumentiert einen Fehler, statt ihn zu beheben; die stille Filterunterdrückung bliebe.
- **Nur `line_ids`/`from`/`to` härten, `defaultHook` nicht anfassen**: verworfen — hätte den größeren Teil des Vertragsbruchs (`per_page`, `page`, `status` und alle künftigen Parameter) offen gelassen.
- **Ungültige Elemente weiter ignorieren, nur die leere Ergebnisliste ablehnen**: verworfen, siehe Entscheidung 2.

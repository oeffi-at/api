# ADR-0010: `GET /v1/context`s `weather`-Feldform

- **Status**: Accepted
- **Datum**: 2026-08-17

## Kontext

Phase 5, Modul 2 des ursprünglichen Rebuild-Plans verlangt einen serverseitigen GeoSphere-Wetter-Provider, dessen Ergebnis über `GET /v1/context` ausgeliefert wird (`weather`-Feld, bisher in Phase 2 hartcodiert `null`).

Zwei potenzielle Vorlagen für die Feldform existieren, und sie widersprechen sich:

1. **Legacys tatsächliche Server-Wahrheit** (`WeatherService::currentForApi()`, `ContextController::get()` im Vorgängersystem): `{temperature_c, observed_at, fetched_at, station, is_hot, status}` (Unix-Timestamps, `status ∈ {ok,stale,error}`) oder `null`.
2. **Der Frontend-TypeScript-Typ** `WeatherInfo` (`src/lib/types` im `oeffi`-Repository, per Phase 0 dokumentiert): `{is_hot: boolean, temperature?: number|null, timestamp: number, stale?: boolean}`.

Diese beiden Formen stimmen in Feldnamen und Struktur **nicht überein** (`temperature_c` vs. `temperature`, kein `fetched_at`/`station`/`status` im Frontend-Typ, `stale` als Boolean statt eines dreiwertigen `status`). Phase 0 konnte nicht klären, ob der Frontend-Typ tatsächlich gegen echte Server-Antworten verifiziert wurde oder eine spekulative/veraltete Annahme ist — er ist nicht Teil dieser Aufgabe und wird hier nicht als verbindlich behandelt.

## Entscheidung

Die neue v1-`weather`-Feldform folgt der **Server-Wahrheit**, nicht dem ungeprüften Frontend-Typ, im v1-üblichen `snake_case` und mit ISO-8601-Zeitstempeln (API-Grundsatz aus dem Rebuild-Plan: „einheitliche Zeitdarstellung, vorzugsweise ISO 8601 mit Zeitzone" — bewusste Verbesserung gegenüber legacys Unix-Timestamps, siehe ADR-0005: „Das bisherige API-Verhalten ist keine zwingende Vorlage für die neue v1"):

```json
{
  "station": "11035",
  "temperature_c": 23.4,
  "observed_at": "2026-08-17T12:00:00.000Z",
  "fetched_at": "2026-08-17T12:03:00.000Z",
  "is_hot": false,
  "status": "ok"
}
```

oder `null`, solange noch nie ein gültiger Wert abgerufen werden konnte (kein erfundener Wert, mirrors legacys `currentForApi()`-Null-Guard).

`status` bleibt das dreiwertige `ok|stale|error` (nicht auf ein Boolean `stale` reduziert) — trägt mehr Information und ist konsistent mit `sources[].status` im selben Response.

## Konsequenzen

- Positiv: `weather` folgt derselben Namens-/Zeitformat-Konvention wie der Rest der v1-API (`sources[].last_success_at` etc. sind bereits ISO-Strings).
- Negativ: Phase 4 (Frontend-Integration, eigene Aufgabe im `oeffi`-Repository) muss `WeatherHeatNotice.svelte`/den `WeatherInfo`-Typ an diese reale Form anpassen — das war ohnehin nötig, da der bestehende Frontend-Typ laut Phase-0-GAP nicht verifiziert gegen eine echte Server-Antwort ist.
- `revision` (der Cache-Buster-Hash in `GET /v1/context`) bleibt unverändert rein auf `disruptions` bezogen — ein Wetterwert-Wechsel löst keine neue `revision` aus (siehe context.route.ts's Moduldoku); das Frontend erkennt eine geänderte Wetterlage stattdessen einfach am nächsten 30-Sekunden-Poll selbst, ohne zusätzlichen Reload-Trigger.

## Alternativen

- **Frontends `WeatherInfo`-Form 1:1 übernehmen**: verworfen — unverifizierte Altlast (Phase-0-GAP), Unix-Timestamps statt ISO 8601 widerspräche dem API-Grundsatz, und ein Boolean `stale` verliert die `error`-Unterscheidung, die `WeatherService`s eigene Zustandsmaschine bewusst trifft.
- **`weather` in `revision` einrechnen**: verworfen — würde jeden 10-Minuten-Wetter-Refresh zu einem vollen Störungslisten-Reload beim Client zwingen, obwohl sich an den Störungsdaten nichts geändert hat.

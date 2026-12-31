# ADR-0012: Störungsbestätigungen — Missbrauchsschutz, Datenschutz, Aufbewahrung, Aussagekraft

- **Status**: Accepted
- **Datum**: 2026-08-17

## Nachtrag (2026-12-31): Hash mit Geheimnis, Löschen bei jeder Bestätigung

`client_hash` ist jetzt ein HMAC-SHA-256 mit einem zufälligen Schlüssel, der nur im Speicher des laufenden Prozesses liegt. Aus den gespeicherten Werten lässt sich die Adresse damit nicht mehr durch Ausprobieren ermitteln. Zeilen, deren Dedup-Fenster abgelaufen ist, werden bei jeder Bestätigung gelöscht statt nur gelegentlich. Folge: Nach einem Neustart erkennt der Dienst frühere Bestätigungen nicht wieder, dieselbe Person kann dann noch einmal bestätigen. Für einen reinen Anzeige-Zähler ist das in Ordnung. Punkt 3 und 4 beschreiben den neuen Stand.

## Nachtrag (2026-09-06): Rate-Limit über den optionalen Redis

Seit [ADR-0021](./0021-optionaler-redis-cache.md) gibt es Redis als **optionale** Komponente. `platform/security/shared-rate-limiter.ts` legt das Rate-Limit auf diesen geteilten Store, mit dem prozesslokalen Limiter als Rückfallebene, wenn Redis fehlt oder nicht antwortet.

**Das Dedup-Fenster bleibt vollständig in PostgreSQL.** Es ist die maßgebliche Grundlage für `confirmation_count`, und ein Store, dessen Einträge bei Neustart oder Speicherdruck verschwinden können, würde doppelt zählen.

## Nachtrag (2026-11-07): `Retry-After` bei jeder Rate-Limit-Antwort

Jede 429-Antwort (`rate_limited`) der Limiter — `GET /v1/monitor/stations/{id}/departures` und `/disruptions`, `GET /v1/disruptions/stats`, `POST /v1/disruptions/{id}/confirmations` — trägt `Retry-After: <ganze Sekunden, mindestens 1>` = verbleibende Zeit bis zum Ende des aktuellen Zählfensters.

- `AsyncRateLimiter.allow(): Promise<boolean>` wurde zu `check(): Promise<{ allowed, retryAfterSeconds }>`; der synchrone Limiter bekam `check` zusätzlich zu `allow` (der Alarm-Limiter im Error-Handler nutzt weiter `allow`).
- **Redis-Pfad (Fixed Window):** die Restzeit wird nur aus dem Bucket berechnet, `(bucket + 1) * windowMs - now` mit `bucket = floor(now / windowMs)`, aufgerundet und auf 1..`ceil(windowMs/1000)` begrenzt. Es gibt keinen zusätzlichen Redis-Roundtrip, auch nicht im Normalfall. Die Zeitbasis ist die Uhr des API-Prozesses, wie schon für den Bucket-Key.
- **Lokaler Pfad:** `windowStart + windowMs - now`, gleich gerundet und begrenzt. Das lokale Fenster beginnt mit dem ersten Request statt an der Uhr, die Restzeit ist deshalb im Fallback eine Näherung an das, was Redis liefern würde.
- Transport: `AppError` kann optionale Antwort-Header tragen, der Error-Handler setzt sie. Der 503-Zweig („Datenbank ausgelastet“) ist unverändert.
- Vertrag: additiv; die 429-Responses in `openapi/openapi.json` beschreiben den Header `Retry-After`. Body und Status ändern sich nicht.

## Nachtrag (2026-09-06): Proxy-Header nur von einer vertrauenswürdigen Gegenstelle

`platform/security/client-ip.ts` liest `X-Forwarded-For` und `X-Real-IP` nur, wenn die Verbindung von einem als vertrauenswürdig konfigurierten Proxy kommt (`TRUSTED_PROXY_IPS`, Standard: Loopback und private Bereiche). Sonst zählt die Adresse der Verbindung. Das Ergebnis muss eine gültige IP-Adresse sein.

## Kontext

Phase 5, Modul 4 des ursprünglichen Rebuild-Plans verlangt eine "Störungsbestätigung"-Funktion, aber ausdrücklich erst nach Klärung von vier Punkten: Missbrauchsschutz, Datenschutz, Aufbewahrungsdauer und Aussagekraft ("Störungsbestätigungen werden erst in einer eigenen Phase entworfen. Vor der Implementierung müssen Missbrauchsschutz, Datenschutz, Aufbewahrungsdauer und Aussagekraft geklärt werden.").

Anders als die übrigen Phase-5-Module hat dieses **kein Legacy-Vorbild** — das Vorgängersystem kannte keine "Störungsbestätigung"-Funktion. Das bestehende Frontend zeigt lediglich einen externen Link zu einem Wiener-Linien-Formular ("Störungsbestätigung bei Wiener Linien anfordern") — eine offizielle Bestätigung durch Wiener Linien selbst, nicht durch öffi.at. Modul 4 ist eine neue, eigene öffi.at-Funktion, die diesen externen Link ergänzt, nicht ersetzt.

## Entscheidungen

### 1. Aussagekraft: rein informativer Anzeige-Zähler

Eine Bestätigung erhöht ausschließlich `disruptions.confirmation_count` — einen für die API-Konsumenten sichtbaren Zähler ("N Personen haben das bestätigt"). Sie wirkt sich **nicht** auf `status`, `kind`, Sichtbarkeit oder irgendein anderes Feld der Störung selbst aus. Verworfen: Bestätigungen als internes Datenqualitätssignal zu verwenden (z. B. Story wird auffällig markiert, wenn Bestätigungen ausbleiben) — deutlich höheres Missbrauchspotenzial (koordiniertes Falsch-Bestätigen könnte reale Störungsanzeigen beeinflussen) für einen Nutzen, der für diese erste Umsetzung nicht gebraucht wird.

### 2. Missbrauchsschutz: zweistufig, kein Login

Die gesamte API ist bewusst ohne Auth (`app.ts`: "Die API ist rein lesend und ohne Auth ... ein einfacher Origin-Allowlist-Check genügt") — ein Login nur für Bestätigungen einzuführen wäre unverhältnismäßig für einen reinen Anzeige-Zähler. Stattdessen zwei unabhängige, IP-basierte Schutzschichten:

- **Rate-Limit** (`platform/security/rate-limiter.ts`): begrenzt, wie viele Bestätigungen ein Client in kurzer Zeit über alle Störungen hinweg abgeben kann.
- **Dedup-Fenster** (`modules/disruptions/confirmations-repository.ts`): ein Client kann dieselbe Störung innerhalb des Fensters (`DEDUP_WINDOW_MS`) nur einmal bestätigen.

Beide zusammen decken Muster ab, die eine einzelne Maßnahme jeweils offen ließe. Zur Bestimmung der Client-IP siehe Nachtrag oben.

### 3. Datenschutz: keine rohe IP wird je gespeichert

`disruption_confirmations.client_hash` speichert einen HMAC-SHA-256 der IP-Adresse (`confirmations-repository.ts:hashClientIp`), niemals die Adresse selbst. Der Schlüssel wird beim Start des Prozesses zufällig erzeugt und nirgends gespeichert.

### 4. Aufbewahrung: zwei getrennte Lebenszyklen

- **`disruptions.confirmation_count`**: lebt so lange wie die Störung selbst — dieselbe "für immer behalten"-Entscheidung wie `disruption_versions` aus Phase 3. Ein einzelner Zähler pro Störung ist kein wachsendes Datenschutzrisiko.
- **`disruption_confirmations`** (Dedup-Zeilen): kein permanentes Pro-Nutzer-Log. Zeilen werden aktiv gelöscht, sobald ihr Dedup-Fenster überschritten ist: Jede Bestätigung löscht alle abgelaufenen Zeilen, ein eigener Job ist dafür nicht nötig.

## Konsequenzen

- Positiv: keine Schemaänderung an bestehenden API-Verträgen außer einem rein additiven Feld (`confirmation_count`); erstes Schreib-Endpoint der API, aber ohne Auth-Infrastruktur einzuführen.
- Offene Frage für eine mögliche spätere Aufgabe: ob `confirmation_count` künftig doch ein Datenqualitätssignal werden soll — bewusst nicht in dieser Aufgabe entschieden (siehe Punkt 1).

## Alternativen

- **Login/Session-basierte Bestätigung**: verworfen — unverhältnismäßiger Aufwand (erste Auth-Einführung in der gesamten API) für einen niedrigschwelligen Anzeige-Zähler.
- **Bestätigungen als Datenqualitätssignal**: verworfen für diese erste Umsetzung, siehe Punkt 1.
- **Redis/externer Store für das Dedup**: verworfen, siehe Nachtrag oben. Für das Rate-Limit ist er inzwischen optional.

# ADR-0019: Begrenzte Retries in `safeFetch` — Klassifikation, Scope, Live-Monitor-Ausnahme

- **Status**: Accepted
- **Datum**: 2026-09-01

## Nachtrag (2026-09-06): `totalTimeoutMs` galt pro Redirect-Hop — Budgetrechnung war zu optimistisch

Die unten in „Konsequenzen" geprüfte Worst-Case-Rechnung `(1 + maxRetries) × totalTimeoutMs` traf nicht zu. `attemptFetch()` legte pro Redirect-Hop einen neuen `AbortController` mit einem **vollen neuen** `totalTimeoutMs`-Timer an und löschte den vorherigen beim Weitergehen. Der tatsächliche Worst Case war damit `(1 + maxRetries) × (maxRedirects + 1) × totalTimeoutMs` — bei den Standard-Timeouts also rund 270 s statt der dort genannten 46 s, bei den WFS-Timeouts entsprechend mehr. Die Option und ihr Name versprechen einen Gesamt-Timeout für den Versuch; geliefert wurde ein Per-Hop-Timeout.

**Korrektur:** `attemptFetch()` setzt die Deadline jetzt einmal zu Beginn des Versuchs (`Date.now() + totalTimeoutMs`). Jeder Hop bekommt nur noch die verbleibende Zeit; ist sie aufgebraucht, endet der Versuch als `retryable` (dieselbe Klasse wie ein Timeout-Abort, siehe Entscheidung 2). Der Connect-Timeout bleibt bewusst pro Hop — ein langsamer Verbindungsaufbau ist eine Hop-Eigenschaft — wird aber auf die verbleibende Gesamtzeit gedeckelt. Damit stimmt die Budgetrechnung in „Konsequenzen" wieder, und zwar unabhängig davon, wie viele Redirects eine Quelle einbaut.

Belegt in `src/platform/http/safe-http-client.test.ts` mit Fake-Timern: eine Kette aus 400-ms-Hops gegen ein 1000-ms-Budget bricht nach drei `fetch`-Aufrufen ab; gegen den Stand vor dieser Änderung waren es sechs, also die volle `maxRedirects + 1`-Kette. Ergänzend geprüft, dass eine Kette innerhalb des Budgets weiterhin ganz durchläuft und dass ein von der Deadline abgeschnittener Versuch wie vorgesehen erneut versucht wird.

Nicht betroffen: Fehlerklassifikation, Retry-Anzahl und Backoff (Entscheidung 1 und 2) sowie die Ausnahme für den Live-Abfahrtsmonitor (Entscheidung 3), der mit `maxRetries: 0` ohnehin nur einen Versuch unternimmt — dessen Redirect-Kette konnte allerdings bis zu diesem Fix ebenfalls ein Vielfaches des Timeouts kosten, direkt in einem Nutzer-Request.

## Nachtrag (2026-09-06): `safeFetch` kann jetzt POST — mit ausdrücklich abgeschaltetem Retry

`SafeFetchOptions` ist um `method`, `headers` und `body` erweitert. Anlass ist der Brevo-Mailversand aus [ADR-0022](./0022-betriebs-benachrichtigungen.md): `docs/ARCHITECTURE.md` §5 verlangt, dass _aller_ ausgehende HTTP-Verkehr durch diesen Client geht, und eine Ausnahme für einen einzelnen Aufrufer wäre der Anfang vom Ende dieser Regel. Host-Allowlist (auf jedem Redirect-Hop), Connect-/Total-Timeout, Byte-Deckel und die Retry-Klassifikation unten gelten unverändert.

Wichtig für jeden künftigen POST-Aufrufer: **die Retry-Logik dieses ADRs ist auf idempotente Abrufe zugeschnitten.** Ein POST ist das im Allgemeinen nicht — der Mailversand setzt deshalb ausdrücklich `maxRetries: 0`, weil ein Retry nach einem Timeout dieselbe Mail ein zweites Mal zustellen könnte. Der Docblock der Option benennt das; wer POST benutzt, muss diese Entscheidung bewusst treffen.

## Kontext

Es gab vereinzelte (nicht dauerhafte) Fehlschläge beim GeoSphere-Wetterabruf. Untersuchung des geteilten `platform/http/safe-http-client.ts` (verwendet von allen sieben HTTP-Aufrufern: Wiener-Linien-Verkehr/-News, ÖBB, statischer WL-Netzimport, Abfahrtsmonitor-Verzeichnisimport, GeoSphere, News-Medien-Downloads, Live-Abfahrtsmonitor-Proxy) ergab: `safeFetch()` hatte **keinerlei Retry-Logik** — ein einzelner transienter Netzwerkfehler, Timeout oder 5xx ließ den jeweiligen Aufruf sofort fehlschlagen. Das betrifft nicht nur GeoSphere, sondern strukturell jeden der sieben Aufrufer gleichermaßen.

Der ursprüngliche Rebuild-Plan forderte unter „Schutz vor fehlerhaften Feeds" ausdrücklich _„Timeouts **und begrenzte Retries**"_ — bislang war nur die Timeout-Hälfte davon umgesetzt. Die einzelnen Importjobs sind bereits fail-safe (Deletion Guard, `ok`/`stale`/`error`-Zustandsmaschine, letzter gültiger Wert bleibt erhalten), aber ein fehlender Retry bedeutet, dass jede kurze transiente Störung sofort als vollständiger Fehlschlag des jeweiligen Cronjob-Laufs verbucht wird, statt sich selbst innerhalb desselben Laufs zu erholen.

## Entscheidung

### 1. Retry direkt in `safeFetch()`, nicht pro Provider

Zwei neue optionale `SafeFetchOptions`-Felder mit Defaults (gleiches Muster wie das bestehende `maxRedirects?: number`): `maxRetries` (Default `2`) und `retryDelayMs` (Default `500`, verdoppelt sich pro Versuch). Da beide optional mit sinnvollem Default sind, bekommt **jeder** bestehende Aufrufer den Retry automatisch, ohne selbst geändert werden zu müssen — konsistent mit dem Rebuild-Plan-Grundsatz, Querschnittsverhalten (wie schon Timeouts, Byte-Cap, Host-Allowlist) an einer einzigen, geteilten Stelle zu lösen statt es in sieben Provider-Clients zu duplizieren.

### 2. Nur tatsächlich transiente Fehlerklassen sind retryable

Ein erneuter Versuch (immer als vollständig neuer Durchlauf ab der ursprünglichen URL, nicht ab einer Zwischen-Redirect-Station) erfolgt **nur** bei:

- einem von `fetch()` geworfenen Fehler (Netzwerkfehler **und** der eigene Timeout-Abort — beide liefen bereits vorher in denselben `catch`-Block);
- einer 5xx-Antwort.

**Fatal** (kein Retry, sofortiger Abbruch) bleiben: 4xx-Antworten (ein erneuter Versuch würde deterministisch dasselbe Ergebnis liefern), verbotener Host/Scheme, überschrittener Byte-Cap, eine ungültige URL sowie ein fehlender/erschöpfter Redirect. Ein Retry auf einem deterministisch falschen Ergebnis würde den Aufrufer nur unnötig verzögern.

Zusätzlicher, beim Umbau entdeckter Fund: `readWithByteCap()`s Stream-Lesevorgang (`reader.read()`) war nicht gegen eine mitten im Download geworfene Exception (z. B. Verbindungsabbruch) abgesichert — ein Widerspruch zum Moduldoc-Versprechen „wirft nie". Jetzt abgefangen und ebenfalls als `retryable` klassifiziert.

### 3. Ausnahme: Live-Abfahrtsmonitor-Proxy bleibt bei einem Versuch

`monitor-realtime-client.ts` (`GET /v1/monitor/stations/{id}/departures`) ist der einzige der sieben Aufrufer, der synchron pro eingehendem Nutzer-Request läuft, nicht in einem Hintergrund-Cronjob. Automatische Retries dort würden bei einer Störung sowohl die Nutzer-Latenz erhöhen als auch die Anfragelast gegenüber Wiener Linien' Live-API pro Nutzer-Request vervielfachen — genau der Kostenschutz-Punkt, den [ADR-0013 §3](./0013-monitor-stop-identity.md) für diesen Endpoint bereits benennt. Er übergibt deshalb explizit `maxRetries: 0`.

### 4. Bewusst nicht Teil dieser Entscheidung

Keine granulare Fehlerursachen-Diagnose (Timeout vs. 5xx vs. kaputte Antwort im Log unterscheidbar machen) — nur der Retry-Mechanismus selbst. `safeFetch()` bleibt logger-los und liefert weiterhin nur `null`/Result; Retry-Versuche sind für Aufrufer nicht einzeln sichtbar.

## Konsequenzen

- Positiv: schließt die vom Rebuild-Plan geforderte Lücke einmalig für alle sieben Aufrufer, kein Provider-Client musste angepasst werden (bis auf die eine bewusste Ausnahme).
- Positiv: behebt nebenbei eine latente „wirft doch"-Lücke beim Stream-Lesen.
- Negativ/Kosten-Budget geprüft: Worst-Case-Laufzeit eines einzelnen `safeFetch`-Aufrufs mit ausgeschöpften Retries beträgt `(1+maxRetries) × totalTimeoutMs` zzgl. Backoff-Wartezeit — bei den Standard-HTTP-Timeouts (`HTTP_TOTAL_TIMEOUT_MS=15s`) rund 46s, bei den größeren WFS-Timeouts (`WL_STATIC_DATA_TOTAL_TIMEOUT_MS=60s`) rund 182s. `run-frequent-imports.ts` reiht vier Sub-Jobs sequenziell (WL-Verkehr, WL-News, ÖBB, Wetter) — selbst im unrealistischen Extremfall, dass alle vier gleichzeitig ihre Retry-Budgets ausschöpfen, bleibt die Gesamtlaufzeit (~186s) klar unter dem 5-Minuten-Cronintervall. Der tägliche statische Import (Timeout-Budget ~182s pro der zwei parallelen WFS-Abrufe) hat ohnehin viel Spielraum gegenüber seinem täglichen Intervall.
- Offen: keine Retry-Tuning-Konfiguration über Umgebungsvariablen (bewusst, siehe Entscheidung 1 — Defaults reichen für den aktuellen Bedarf; bei Bedarf später ergänzbar, da die Felder bereits optional auf `SafeFetchOptions` liegen).

## Alternativen

- **Retry nur im GeoSphere-Client**: verworfen — die Lücke ist strukturell in `safeFetch` selbst, nicht GeoSphere-spezifisch; eine isolierte Lösung hätte dieselbe fehlende Retry-Logik für WL/ÖBB/Static-Data/Monitor-Static unangetastet gelassen und wäre bei der nächsten „vereinzelten" Meldung für einen anderen Provider erneut nötig gewesen.
- **Kein Retry, nur bessere Fehlerursachen-Diagnose im Log**: verworfen — behebt nicht die eigentliche Rebuild-Plan-Vorgabe „begrenzte Retries".
- **Einheitlicher Retry-Default auch für den Live-Monitor-Proxy**: verworfen — siehe Entscheidung 3, Kostenschutzgründe aus ADR-0013.

## Nachtrag 2027-01-01: längerer Abstand beim täglichen Netzdaten-Import

Der WFS-Dienst der Stadt Wien antwortet zeitweise in Schüben mit 500. Die Standardversuche (zwei Wiederholungen in 1,5 s) können komplett in einen solchen Schub fallen, und der nächste Lauf folgt erst am nächsten Tag. `static-data-client.ts` übergibt deshalb `maxRetries: 5` und `retryDelayMs: 5000` (Wartezeit zusammen 155 s). Das Zeitbudget je Abruf steigt im Extremfall von rund 182 s auf rund 515 s, was für einen täglichen Hintergrundlauf unkritisch ist. Der Client nutzt außerdem `safeFetchWithOutcome` und meldet dem Job den Grund des letzten Fehlschlags fürs Log, ebenso `invalid_json` und `invalid_data`, wenn eine Antwort zwar ankommt, aber nicht lesbar ist. Der Default in `safeFetch` bleibt unverändert.

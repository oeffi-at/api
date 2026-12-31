# ADR-0022: Betriebs-Benachrichtigungen per E-Mail — Auslöser, Wiederholungsregel, Datenschutz

- **Status**: Accepted
- **Datum**: 2026-09-06

## Kontext

Das Backend meldet sich nicht. Es gab bis hierher **keinerlei** Benachrichtigungs-, Alarmierungs- oder Webhook-Code.

Der Deletion Guard kann einen Import blockieren und tut damit genau das, wofür er gebaut ist: nichts anwenden. Sichtbar ist das nur in einer Logzeile und im `message`-Feld von `GET /v1/context`, das jemand abrufen müsste. Genau diese Klasse von Störung — „das System arbeitet korrekt und tut absichtlich nichts" — bemerkt niemand von selbst.

Die Vorgabe dazu (2026-09-06): Nicht jeder einzelne Fehler beim Abruf der Live-Daten wird gemeldet, sondern erst, wenn auch die Wiederholung fehlschlägt. Die Benachrichtigung geht nur an den Betreiber und enthält keine Nutzerdaten.

## Entscheidungen

### 1. Zwei Transportwege, per Umgebungsvariable umschaltbar

`NOTIFY_TRANSPORT=smtp` nutzt einen generischen SMTP-Versand über `nodemailer`, `NOTIFY_TRANSPORT=brevo` Brevos HTTP-API. Beide werden gebraucht, nicht nur einer: SMTP ist anbieterneutral (Brevos eigenes Relay funktioniert damit ebenso wie jeder andere Anbieter, kein Lock-in), aber manche Umgebungen lassen keine ausgehenden SMTP-Verbindungen zu. Dafür gibt es die HTTP-API.

Ist `NOTIFY_TRANSPORT` nicht gesetzt, ist die gesamte Alarmierung aus. Ist er gesetzt, fehlen aber Pflichtfelder, **bricht der Start hart ab** statt still nichts zu tun (dasselbe Muster wie `LEGACY_API_BASE` in `platform/config/env.ts`): eine halb konfigurierte Alarmierung ist schlimmer als gar keine, weil man sich auf sie verlässt.

Die Mail-Konfiguration hat ein **eigenes** Zod-Schema (`platform/notifications/mail-config.ts`), nicht einen Anbau an `env.ts` — dieselbe Begründung wie bei `legacy-mysql-config.ts`: `env.ts`s Felder sind für jeden Prozess Pflicht, und weder der API-Prozess noch ein Importjob darf eine neue verpflichtende Mail-Abhängigkeit bekommen.

### 2. Der Brevo-Versand geht durch `safeFetch`, nicht daran vorbei

`docs/ARCHITECTURE.md` §5 verlangt, dass _aller_ ausgehende HTTP-Verkehr durch den SSRF-gehärteten Client geht. Der konnte bis hierher nur GET ohne Header und Body. Statt für einen einzelnen Aufrufer eine Ausnahme zu bauen, wurde `SafeFetchOptions` minimal-invasiv um `method`, `headers` und `body` erweitert; Host-Allowlist (auf **jedem** Redirect-Hop), Timeouts, Byte-Deckel und Redirect-Prüfung gelten unverändert. Ein Testfall hält fest, dass ein Redirect vom konfigurierten Brevo-Host weg abgelehnt wird — sonst könnte eine umgelenkte Antwort den API-Key an einen fremden Host tragen.

Für den Mailversand gilt `maxRetries: 0`: `POST /v3/smtp/email` ist nicht idempotent, ein Retry nach einem Timeout könnte dieselbe Mail ein zweites Mal zustellen. Eine Mail zu verlieren ist hier besser, als eine doppelt zu schicken — und der nächste Cron-Lauf holt es ohnehin nach.

### 3. „Erst bei der Wiederholung" — über das Alter des letzten Erfolgs, nicht über einen Laufzähler

Das ist die inhaltliche Kernentscheidung. Nahe lag ein Zähler („zwei aufeinanderfolgende `import_runs` mit Status ≠ success"), er ist aber für einen Teil der Quellen gar nicht formulierbar: `refresh-weather.ts` schreibt überhaupt keine `import_runs`-Zeilen, und `source_status` hält je Quelle genau **eine** Zeile ohne Historie.

Stattdessen: gemeldet wird, wenn der **letzte Erfolg länger zurückliegt als etwa zwei Importintervalle**. Das bedeutet dasselbe, gilt für alle Quellen gleichermaßen und braucht keinen neuen Datenpfad — der Zustand steht bereits vollständig in `source_status`. Konkret 10 Minuten für die Fünf-Minuten-Quellen (`wl_traffic`, `wl_news`, `oebb`, `weather`) und 25 Stunden für die täglichen (`static_data`, `monitor_static`); eine hier nicht gelistete künftige Quelle bekommt vorsichtshalber den größeren Wert.

Nebenbei ist die Regel dadurch strenger als die Vorgabe verlangt: `safeFetch` wiederholt bereits _innerhalb_ eines Laufs (3 Versuche, ~46 s, ADR-0019). Ein gemeldeter Fehler bedeutet damit „mindestens sechs Abrufversuche über zwei Läufe hinweg sind gescheitert", nicht „zwei".

Zwei Ausnahmen von der Wartezeit, beide bewusst:

- **Ein blockierter Deletion Guard meldet sofort** — seit dem Nachtrag vom 2026-09-27 nur noch bei den täglichen Quellen (`static_data`, `monitor_static`) und bei unbekannten Quellen. Er heißt „wir haben absichtlich nichts angewendet, weil der Feed kaputt aussah", ein Zustand, der sich nicht von selbst auflöst. Bei den Fünf-Minuten-Quellen wird die Meldung entprellt, siehe Nachtrag.
- **Eine Quelle, die noch nie erfolgreich war, meldet sofort.** Es gibt keinen letzten Erfolg, dessen Alter man abwarten könnte.

Die gesamte Regel ist eine **reine Funktion** über einen Zustands-Schnappschuss (`platform/notifications/alert-rules.ts`) — ohne Datenbank, Uhr oder Mailversand. Genau deshalb ist die schwer zu treffende Grenze zwischen „Rauschen" und „sieh nach" vollständig unit-testbar.

### 4. Was sonst noch meldet

- **Datenbank nicht erreichbar**, in zwei Rollen: der laufende API-Prozess prüft sich alle fünf Minuten selbst (`app/health-watchdog.ts`) und meldet nur **Zustandswechsel** — gesund→weg und weg→gesund; ein Cronjob, der den Quellenzustand nicht lesen kann, meldet das direkt. Ein externer Checker ist dafür nicht nötig.
- **Unerwartete HTTP-500** (der Nicht-`AppError`-Zweig in `app/error-handler.ts`, per Definition ein unerwarteter Serverfehler).
- **Entwarnung**, wenn eine gemeldete Quelle wieder liefert — genau einmal, und nur wenn vorher tatsächlich gemeldet wurde.

### 5. Der Cooldown steht in PostgreSQL, nicht im optionalen Redis

Neue Tabelle `notification_state` (Migration `20260906120000`), eine Zeile je Meldungsschlüssel, keine Historie.

Zwei Gründe gegen Redis: die Alarmierung darf nicht von der optionalen Komponente abhängen (ein Redis-Ausfall ist selbst ein meldenswerter Zustand), und Cronjob-Prozesse enden nach jedem Lauf — ein Vermerk im Prozessspeicher überlebt das nicht. Ohne Cooldown mailte eine seit Tagen defekte Quelle alle fünf Minuten.

„Darf ich senden?" und „ich habe gesendet" sind **eine** SQL-Anweisung (`INSERT … ON CONFLICT DO UPDATE … WHERE … RETURNING`). Damit können zwei gleichzeitig laufende Prozesse — etwa ein manuell gestarteter Import neben dem Cronjob — nicht beide dieselbe Mail verschicken, und es gibt kein Zeitfenster zwischen Prüfen und Vermerken.

Eine inhaltlich **geänderte** Meldung (andere Signatur) kommt sofort durch: aus „Feed nicht ladbar" wird „Deletion Guard blockiert" ist eine neue Information, keine Wiederholung.

Für den einen Fall, in dem dieser Cooldown nicht benutzbar ist — die Datenbank ist ja gerade das Problem —, übernimmt eine Datei mit einem Zeitstempel (`platform/notifications/file-cooldown.ts`, Ablage über `NOTIFY_STATE_DIR`). Bewusst ohne Locking: konkurrieren zwei Prozesse, ist die schlimmste Folge eine doppelte Mail in genau der Minute, in der die Datenbank ausfällt.

### 5a. Ein Vermerk entsteht erst, wenn die Mail auch ankam

Nachgetragen 2026-09-06 nach einem Review-Befund am ersten Entwurf. Der Cooldown wurde dort vor dem Versand gesetzt — schlug dieser fehl, galt eine **nie angekommene** Meldung als verschickt und war für die volle Cooldown-Dauer unterdrückt. Bei einer Entwarnung war es schlimmer als das: sie löscht die offene Meldung, also war ein fehlgeschlagener Versand endgültig verloren. Beides trifft genau die vorübergehenden Transportfehler, die der Notifier ohnehin abfängt.

Umgesetzt an drei Stellen:

- `transport.send()` sagt dem Aufrufer jetzt, ob zugestellt wurde. Schlug es fehl, wird der Zustandsvermerk zurückgenommen: eine Störungsmeldung wird wieder meldebereit, eine Entwarnung stellt ihre offene Meldung wieder her und wird beim nächsten Lauf erneut versucht.
- Für den Datei-Cooldown ist `claimFileCooldown()` in `isCooldownExpired()` und `recordCooldown()` geteilt — Prüfen darf nichts vermerken, vermerkt wird erst nach erfolgreicher Zustellung.

### 5b. Die Ausfallmeldung des Watchdogs führt nicht durch die Datenbank

Ebenfalls aus demselben Review. Der Watchdog meldete den Datenbankausfall über `report()` — das aber zuerst `claimNotification()` gegen genau die fehlende Datenbank versucht, scheitert und nie zum Versand kommt. Die wichtigere der beiden Meldungen wäre also nie angekommen, während die Entwarnung später sehr wohl angekommen wäre (die Datenbank ist dann ja wieder da) — ein „alles wieder gut" ohne vorangegangene Warnung.

`Notifier.reportWithoutCooldown()` überspringt den Datenbankzugriff vollständig. Der Aufrufer verantwortet dafür die Entprellung selbst — beim Watchdog übernimmt das der Zustandswechsel, den dieser langlebige Prozess ohnehin verfolgt. Ein Neustart während eines Ausfalls kann dadurch eine Meldung wiederholen; das ist der richtige Kompromiss gegenüber einer Meldung, die gar nicht kommt.

Für die 500er kommt eine zweite, prozessinterne Grenze dazu (höchstens drei pro Stunde über den vorhandenen `createRateLimiter`), weil ein Fehlersturm sonst auch die Datenbank belasten würde. Der API-Prozess ist langlebig genug, dass ein In-Memory-Zähler dort genügt.

### 6. Eine Mail je Cron-Lauf, nicht je Teiljob

Der Hook sitzt am Ende von `run-frequent-imports.ts`/`run-daily-imports.ts`, nicht in den vier Orchestratoren. Die sollen laut ADR-0002 reine Orchestrierung bleiben, und ein Blick auf den Gesamtzustand **nach** allen Teiljobs gibt eine Mail pro Lauf statt vier. Der dafür nötige Zustand steht ohnehin schon in `source_status` — es ist kein neuer Datenpfad, nur ein Blick auf den vorhandenen.

### 7. Datenschutz: die Mail sagt, wo es klemmt, und nichts über Nutzer

Auch wenn die Mails nur an den Betreiber gehen, enthalten die Mails **keine** Stacktraces, Anfrage-Parameter, Client-IPs oder Nutzerinhalte — bei einem 500er nur Route, Fehlerklasse und Meldung, mit dem Hinweis, dass die Details samt Request-ID im Log stehen. Das hält die Vorgabe „Logs ohne Secrets und unnötige personenbezogene Daten" auch für diesen neuen Ausgabekanal ein und vermeidet, dass Fehlermeldungen unbeabsichtigt Nutzerdaten aus dem Prozess tragen.

`platform/logging/logger.ts`s `redact.paths` wurde um `SMTP_PASSWORD`, `BREVO_API_KEY` und `*.apiKey` erweitert — der bisherige `*.password`-Glob deckt einen API-Key nicht ab.

### 8. Die Alarmierung wirft nie

Jede Methode des Notifiers fängt ihre eigenen Fehler ab. Ein nicht erreichbarer SMTP-Server darf keinen Importlauf zu einem Fehlschlag machen und keine API-Anfrage kippen — dieselbe Haltung wie `pruneQuietly`/`pruneMediaQuietly` in `jobs/run-wiener-linien-import.ts`. Bei den 500ern läuft der Versand zusätzlich ohne `await`: eine Anfrage wartet nie auf SMTP.

## Nachtrag (2026-09-27): Live-Guard entprellt, erwartete Abläufe, Scheduler-Ausfall

### Anlass

Zwei Fehlbilder:

1. **Mitternachts-Flap.** Zu lokaler Mitternacht fehlen im Feed kurzzeitig viele Störungen, der Lauf danach ist wieder vollständig. Der Guard blockiert zu Recht. Falsch war die sofortige Mail aus Punkt 3 mit der Entwarnung fünf Minuten danach.
2. **Catch-up nach einer Cron-Lücke.** Laufen die Importe länger nicht, enthält die Datenbank noch aktive Störungen, die inzwischen regulär geendet haben. Der erste Feed danach enthält sie zu Recht nicht mehr. Der Guard wertete „vorher aktiv, jetzt nicht im Feed" aber pauschal als verdächtig und blockierte den Catch-up.

Ausdrücklich **nicht** gelöst durch einen höheren `DELETION_GUARD_MAX_RATIO`, eine Stunden-Sonderregel, verschobene Cronzeiten oder „zweimal dieselbe Massenlöschung gesehen = legitim". Ein kaputter Provider kann denselben unvollständigen Feed beliebig oft liefern.

### 1. Meldepolitik je Quelle, als Tabelle

`SOURCE_ALERT_POLICIES` in `platform/notifications/alert-rules.ts` legt je Quelle ausdrücklich fest, was gilt. Die Zuordnung hängt nicht am Namen der Quelle:

| Quelle                          | Cronjob  | Wartezeit Fehler | Deletion Guard meldet   | Scheduler-Alarm nach |
| ------------------------------- | -------- | ---------------- | ----------------------- | -------------------- |
| `wl_traffic`, `wl_news`, `oebb` | frequent | 10 min           | erst nach der Wartezeit | 15 min               |
| `weather`                       | frequent | 10 min           | (hat keinen Guard)      | 15 min               |
| `static_data`, `monitor_static` | daily    | 25 h             | sofort                  | 26 h                 |
| nicht gelistet                  | —        | 25 h             | sofort                  | nicht geprüft        |

**Live-Guard:** Der Import schützt die Daten weiterhin sofort. Entprellt wird nur die Meldung, und zwar mit derselben `lastSuccessAt`-Wartezeit wie bei `source_failing`, ohne eigene Uhr. Ein einzelner Treffer (23:55 Erfolg, 00:00 Guard, 00:05 Erfolg) erzeugt deshalb keine Mail. Weil nichts gemeldet wurde, folgt auch keine Entwarnung. Hält der Guard länger an als die Wartezeit, kommt genau eine Meldung vom Typ `deletion_guard` („blockiert wiederholt") und nach der Erholung genau eine Entwarnung.

**Tägliche Quellen** melden unverändert sofort. Ein täglicher Job hat keinen nächsten Versuch fünf Minuten später.

**Stabile Signatur.** Die Guard-Meldung trägt jetzt die Signatur `deletion_guard`, ohne die Zahlen aus dem Meldungstext. Bei einer Fünf-Minuten-Quelle ändern sich die Zahlen mit jedem Lauf. Als Teil der Signatur hätten sie nach Ablauf der Wartezeit den Cooldown aus Punkt 5 jedes Mal umgangen. Der Wechsel zwischen `source_failing` und `deletion_guard` bleibt eine neue Signatur.

### 2. Erwartbar abgelaufene Störungen sind kein verdächtiges Verschwinden

Fehlende Störungen fallen jetzt in drei Gruppen (`modules/disruptions/domain/expected-expiry.ts`):

- **identity-retired** (ADR-0024): dieser Lauf hat die ID bewusst einem neuen Ereignis zugeordnet;
- **expected-expired**: das effektive Ende jedes aktuellen Mitglieds liegt in der Vergangenheit — seit [ADR-0035](./0035-disruption-lifecycle-member-state.md) aus dem persistierten Member-State (`resume_time ?? end_time` je Mitglied), nicht mehr aus den aggregierten Gruppenzeiten;
- **guarded**: alle übrigen.

Die ersten beiden Gruppen werden immer über den normalen `terminateDisruption()`-Pfad beendet, auch wenn der Guard den Rest blockiert. Status, `deleted_at`, Version und Historie bleiben dadurch konsistent.

Regeln für den Ablauf:

- Eine bekannte `resume_time` entscheidet allein. Liegt die Wiederaufnahme in der Zukunft, läuft die Störung noch.
- Ohne Zeitangabe gilt eine Störung nie als abgelaufen.
- Geprüft wird gegen einen festen Zeitpunkt pro Lauf (`importObservedAt`), nicht gegen die Uhr.
- **Aufzugsmeldungen (`kind='elevator'`) nehmen nie teil.** Ihre `start_time`/`end_time` sind das nächste Reparatur-Slot-Fenster, nicht das Ende des Ausfalls (siehe `kind_meta` im OpenAPI-Vertrag). Sie kommen aus der `newsList` (-1) und aus dem Traffic-Feed (1, 9701).
- ~~Bei gruppierten Störungen sind Zeiten das Maximum über alle Mitglieder (`aggregateGroupTimes`).~~ Überholt durch [ADR-0035](./0035-disruption-lifecycle-member-state.md): Eine Gruppe ist erst erwartbar abgelaufen, wenn **jedes** aktuelle Mitglied ein bekanntes, vergangenes Ende hat. `23:00 + unbekannt` ist unbekannt und bleibt guard-geschützt. Ein fehlender Member-State (Altbestand) zählt als unbekannt.
- Negative Mitgliedsinformation (ein Mitglied fehlt) wird nur nach vom Guard akzeptierten Snapshots und erst beim zweiten aufeinanderfolgenden übernommen. Der Guard selbst wird nur auf dem Pre-Tick-State bewertet (ADR-0035 §3–4).

**Nenner.** `isDeletionSafe` rechnet jetzt mit `guardEligibleBaseline`: den vorher aktiven Störungen ohne identity-retired und ohne expected-expired, also den wiedergefundenen plus den verdächtig fehlenden. Vorher war es die gesamte aktive Menge. Damit kann ein großer Block sicherer Terminierungen einen gleichzeitig kaputten Feed nicht verdünnen: 100 aktiv, 70 abgelaufen, 20 der übrigen 30 fehlen, das sind 67 %, nicht 20 %. Der Kommentar im Repository behauptete das schon für die Retirements, die Rechnung tat es nicht.

**Zahlen in der Mail.** Die Guard-Meldung nennt jetzt alle Zahlen: vorher aktiv, regulär abgelaufen, ersetzt, noch zu bestätigen, unerwartet fehlend und die Quote. `source_status.message` bleibt einzeilig, weil es auch in `GET /v1/context` erscheint. Formatierung und Auswertung dieser Zeile liegen nebeneinander in `platform/notifications/deletion-guard-summary.ts`. Keine IDs und keine Meldungstexte in der Mail.

### 3. Scheduler-Ausfall ist eine eigene Meldung

`reportImportHealth()` läuft in den Cronjobs selbst. Werden sie nicht mehr gestartet, meldet niemand etwas, und `source_status` bleibt stehen, oft auf `ok`. Der ohnehin laufende API-Watchdog (`app/health-watchdog.ts`) liest deshalb im selben Fünf-Minuten-Takt zusätzlich `source_status` (`platform/notifications/scheduler-freshness.ts`). Er beobachtet nur und startet keine Importe.

Kriterium ist `last_attempt_at`: jeder abgeschlossene Versuch zählt, auch ein gescheiterter. Es gibt eine Meldung je Cronjob (`scheduler:frequent`/`scheduler:daily`), weil bei einem Cron-Ausfall alle seine Quellen gemeinsam veralten. Absichtlich abgeschaltete Quellen (`oebb` bei `OEBB_ENABLED=false`) sind ausgenommen. Damit sind drei Zustände auseinanderzuhalten:

| Zustand         | Bedeutung                                        | Meldung, Schlüssel                       |
| --------------- | ------------------------------------------------ | ---------------------------------------- |
| Source failure  | Cron läuft, Quelle liefert nicht verwertbar      | `source_failing`, `source:<quelle>`      |
| Deletion Guard  | Cron läuft, Feed sah unvollständig aus           | `deletion_guard`, `source:<quelle>`      |
| Scheduler stale | seit Längerem kein abgeschlossener Importversuch | `scheduler_stale`, `scheduler:<cronjob>` |

Bei `scheduler_stale` unterscheidet der Text zwei Fälle. War der letzte Stand `ok`, wird der Cronjob vermutlich nicht mehr gestartet, und das ist kein Fehler der Quelle. War der letzte Versuch gescheitert, wird der Cronjob nicht mehr gestartet oder bleibt hängen. Beide Fälle haben unterschiedliche Signaturen.

Ein Cronjob, der nie gelaufen ist, hinterlässt keine `source_status`-Zeile (oder eine ohne `last_attempt_at`) und fiele so nie auf. Der Watchdog prüft deshalb gegen eine Soll-Liste, nämlich alle Quellen mit Policy ohne die absichtlich abgeschalteten. Als Referenz für fehlende Versuche dient der Start des API-Prozesses: Ist nach `schedulerStaleAfterMs` seit diesem Zeitpunkt noch kein Versuch abgeschlossen, meldet er `scheduler_stale` mit dem Hinweis „vermutlich nicht eingerichtet". Diese Fälle haben eine eigene Signatur. Grenze: Jeder Neustart der API beginnt diese Frist neu. Quellen, die schon einmal gelaufen sind, betrifft das nicht.

Voraussetzung ist eine Mail-Konfiguration auch für den API-Prozess. Kein neuer Scheduler.

## Konsequenzen

- Neue Laufzeitabhängigkeit: `nodemailer` (nur für den SMTP-Weg; Brevo läuft über `safeFetch`). Ein eigener SMTP-Client (AUTH, STARTTLS, Zeilenkodierung) wäre eine sicherheitsrelevante Eigenentwicklung ohne Gegenwert.
- Eine neue Tabelle, eine neue Migration, kein Eingriff in bestehende Schemata und kein OpenAPI-Vertragsdrift.
- Die Mail-Konfiguration muss für den API-Prozess und für die Importe gesetzt sein.
- Der Mailversand kostet Laufzeit im Cron-Budget. Deshalb ein einzelner Versuch mit 15-Sekunden-Deckel und eine Mail je Lauf — ADR-0019s Budgetrechnung (~186 s von 300 s im schlimmsten Fall) bleibt gewahrt.

## Alternativen

- **Nur ein Transportweg**: verworfen aus dem in Punkt 1 genannten Grund — der eine ist anbieterneutral, der andere funktioniert auch ohne offenen SMTP-Port.
- **Melden bei jedem fehlgeschlagenen Abruf**: ausdrücklich ausgeschlossen durch die Vorgabe. Bei einem Fünf-Minuten-Takt und gelegentlichen Aussetzern der Wiener-Linien-Feeds wäre die Folge eine Mailflut, die man nach zwei Tagen filtert — und danach hilft die Alarmierung niemandem mehr.
- **Ein Pino-Transport, der mailt**: verworfen. Er säße auf der falschen Ebene — er sähe einzelne Logzeilen, nicht den fachlichen Zustand „diese Quelle liefert seit zwei Läufen nicht", und die gesamte Regel aus Punkt 3 wäre darin nicht formulierbar.
- **Externer Uptime-Checker gegen `GET /v1/health`**: schließt eine andere Lücke (erreicht der Prozess das Internet überhaupt) und bleibt sinnvoll — sieht aber weder den Quellenzustand noch einen blockierten Deletion Guard.
- **Cooldown-Zustand in Redis**: verworfen, siehe Punkt 5.

# ADR-0034: Maschinelle Übersetzung DE → EN als Enrichment

- **Status**: Accepted
- **Datum**: 2026-09-27

## Kontext

Störungsmeldungen sind ausschließlich deutsch. Englischsprachige Fahrgäste sollen künftig eine englische Fassung sehen können. Erster Anbieter ist Azure AI Translator.

Eine Maschinenübersetzung kann falsch sein, kostet pro Zeichen und hängt von einem externen Dienst ab. Fahrgastinformation darf von keinem dieser drei Punkte abhängen. Eine veraltete englische Meldung ist schlimmer als eine deutsche: „Line 60 terminates at Wattmanngasse“ neben einem deutschen „Die Linie fährt wieder regulär.“ ist eine Falschinformation.

## Entscheidung

### 1. Enrichment, nicht kanonische Daten

Das deutsche Original (`title`, `description`, `description_html`) bleibt die einzige Source of Truth und wird nie verändert.

Übersetzungen liegen in eigenen Tabellen (`translation_*`) und werden nur beim Lesen ergänzt. Sie haben keinen Einfluss auf:

- Identität, `public_id`, `content_hash`, `grouping_key`
- Gruppierung, Split/Merge, Klassifikation, Versionierung
- `import_runs`, `source_status`, Importerfolg

Der Übersetzungsjob schreibt keine dieser Tabellen. Ein Snapshot-Test sichert das ab.

### 2. Port und Adapter

`TranslationProvider` (`modules/translations/provider.ts`) ist ein kleiner, batchfähiger Port nur für Übersetzung. Er kennt Quell- und Zielsprache, das Format `text`/`html` und mehrere Inputs. Es gibt keine allgemeine KI-Abstraktion.

Die Azure-Implementierung liegt in `providers/azure-translator/` (Dependency Inversion wie ADR-0002).

### 3. Nachgelagerter Job, kein Translator im Read-Path

`jobs/translate-disruptions.ts` läuft als eigener, fehlerisolierter Schritt nach den Importen im bestehenden Job `run-frequent-imports`.

Der Job läuft nie in `importDisruptionsBatch()`, in dessen Transaktion, in einem GET-Request oder im Frontend. Die API liest ausschließlich gespeicherte Übersetzungen.

### 4. Nur neue Daten — die Eligibility-Grenze

Kein historischer Backfill. Beim ersten aktivierten Lauf schreibt der Job einmalig `translation_watermarks(target_language, first_eligible_version_id = max(disruption_versions.id) + 1, activated_at = now())`. Die Migration setzt das Watermark nicht. Danach bewegt es sich nie wieder: nicht bei Neustart, nicht bei einem Policy-Bump, nicht bei Deaktivierung oder Reaktivierung.

Der **Textursprung** einer Version ist die letzte Version derselben Störung (bis einschließlich dieser), deren Text sich von ihrer Vorgängerin unterscheidet, bzw. Version 1.

- Für die aktuelle Fassung zählt das Paar `(title, description)`. Plaintext ist bewusst gewählt: Ein reiner `<img src>`-Re-Mirror ist kein neuer Text.
- Für History-Einträge zählt `description`.

Ein Text ist **eligible**, wenn sein Ursprung `id >= first_eligible_version_id` **und** `valid_from >= activated_at` hat. Die zweite Bedingung schließt neu eingefügte Zeilen mit historischem Zeitstempel aus, etwa einen erneuten Legacy-Import oder eine Rewind-Reparatur. Beide Bedingungen wirken bei Races konservativ.

Folgen:

- Eine neue Störung ist eligible.
- Neuer Text an einer alten Störung ist eligible; ihre alten Versionen bleiben deutsch.
- Eine reine Zeit-, Status-, Beziehungs-, `provider_meta`- oder Korrelationsänderung schreibt zwar eine neue Version, verschiebt den Ursprung aber nicht und erzeugt keine Übersetzung.
- Unveränderte Altbestände werden nie übersetzt.

Die API prüft dieselbe Regel beim Lesen. Ein Pre-Feature-Text bekommt also auch dann keine Übersetzung, wenn derselbe Text zufällig für eine neue Meldung im Cache liegt.

Neue Störungen, die ein Wartungs-Split (ADR-0029) nach der Aktivierung anlegt, sind neue Störungen und damit eligible.

### 5. Eigener Source Hash

`sha256` über den normalisierten Quelltext: Unicode NFC, CRLF/CR → LF, äußeres `trim`. Es gibt keine weitere Whitespace- oder Semantik-Normalisierung, damit sichtbar verschiedene Texte nie eine Übersetzung teilen.

`disruptions.content_hash` wird bewusst nicht verwendet, weil er Zeiten, Status und Kategorie enthält. Bei jedem Treffer wird zusätzlich geprüft, dass der gespeicherte `source_text` exakt dem gesuchten Text entspricht und zu seinem Hash passt.

### 6. Globaler Cache und Policy-Version

`translation_cache` ist unabhängig von Störung und Transit-Provider.

Der Key besteht aus `translation_provider`, `policy_version`, `source_language`, `target_language`, `format` und `source_hash`. Die Spalte heißt `translation_provider`, weil `provider` im übrigen Schema den Transit-Provider meint.

Gespeichert werden außerdem `source_text`, `translated_text`, `machine_translated_text`, Review- und Quality-Status, Notiz und Zeitstempel. Identische Texte werden global nur einmal übersetzt.

`TRANSLATION_POLICY_VERSION` ist Teil des Keys, damit sich Terminologie, Vor- und Nachbearbeitung oder Provider-Konfiguration später unterscheiden lassen. Der Job behandelt jede vorhandene Zeile eines Quelltexts als erledigt, unabhängig von Policy und Provider. **Ein Policy-Bump übersetzt deshalb nichts Bestehendes neu**, nur neue Texte bekommen die neue Policy. „Kein Backfill“ hat Vorrang vor „Cache-Miss“. Eine gezielte Neuübersetzung einzelner Zeilen gibt es nur als manuelle Admin-Aktion (`retranslate`, §9).

Maschinenläufe schreiben nur mit `ON CONFLICT DO NOTHING` und überschreiben nie eine bestehende Zeile.

### 7. HTML

Übersetzt wird nur das bereits sanitisierte deutsche `description_html`, im HTML-Modus. Das englische `description` wird beim Lesen per `toPlainText()` daraus abgeleitet, damit HTML und Plaintext synchron bleiben und nur ein Request nötig ist.

Vor dem Senden werden `<img>`-Tags durch `<span class="notranslate">[[img:N]]</span>` ersetzt und Link-Öffnungstags durch `<a href="#oeffi-link-N">`. Bild-Markup, gespiegelte `/v1/media/…`-URLs und echte Linkziele verlassen den Prozess also nie.

Nach der Antwort gilt:

- Jeder Platzhalter muss genau einmal zurückkommen, neue Links oder Bilder werden abgelehnt.
- Die Originale werden wieder eingesetzt, und derselbe Sanitizer wie beim Import läuft erneut.
- Die Menge der `img src` und `a href` muss exakt der Quelle entsprechen.
- Jede Abweichung verwirft die Übersetzung, statt sie zu „reparieren“.

### 8. Provenienz, Review und Quality

Der öffentliche Vertrag kennzeichnet Maschinenübersetzung explizit. Das Frontend soll das nicht raten. `provenance` enthält `method: "machine_translation"`, `provider: "azure-ai-translator"`, `source_language`, `review_status`, `quality_status` und `generated_at`.

Review und Quality sind getrennte Achsen:

- `review_status` hat die Werte `machine`, `human_reviewed` und `human_edited`. Ein Azure-Erfolg ergibt immer `machine`. `human_*` entsteht nur durch eine menschliche Aktion über die Admin-CLI.
- `quality_status` hat die Werte `active`, `flagged` und `suppressed`. `flagged` wird weiter ausgeliefert und als `flagged` gekennzeichnet. `suppressed` wird nie ausgeliefert.

### 9. Human Override

`pnpm db:translations` ist eine Wartungs-CLI: standardmäßig Dry-Run, `--force` oder interaktiv mit `JA`. Es gibt kein öffentliches Admin-API. Sie kann auflisten, anzeigen, `flag`, `suppress`, `activate`, `set-review`, `replace`, `revert` und `retranslate`.

- `replace` setzt `human_edited` und behält `machine_translated_text`. HTML wird sanitisiert und muss dieselben Bilder und Links behalten.
- Weil Maschinenläufe nie überschreiben, bleibt eine menschliche Korrektur für exakt denselben Source Hash bestehen.
- Ändert sich der deutsche Text, entsteht ein neuer Hash. Die alte Korrektur wird dann nicht übertragen, der neue Text wird regulär maschinell übersetzt.
- `retranslate` (Nachtrag 2026-11-20) schickt den gespeicherten `source_text` einer bestehenden Zeile erneut an den Translator, mit derselben Vorbereitung und Prüfung wie ein regulärer Lauf (seit Policy 2 also mit geschützten Stationsnamen). Das Ergebnis ersetzt `translated_text` und `machine_translated_text` derselben Zeile, die Zeile bekommt den aktuellen Provider und die aktuelle Policy-Version und wieder `review_status = machine`. Quality-Status und Notiz bleiben, `activate` ist ein eigener Schritt.
  - Ziel ist eine einzelne Zeile (`--id`) oder alle gespeicherten Zeilen einer Störung (`--disruption`). Es entstehen nie neue Zeilen; Texte ohne Übersetzung, etwa von vor der Aktivierung, bleiben unübersetzt (§4).
  - `human_edited` wird nie überschrieben (vorher `revert`). `human_reviewed` ist bewusst erlaubt: Ergibt die Neuübersetzung einen anderen Text, verfällt der Review und die Zeile ist wieder `machine` (die Vorschau weist darauf hin). Ergibt sie denselben Text, bleibt die Zeile samt Review unverändert. Hält schon eine andere Zeile den Ziel-Key (gleicher Text, aktueller Provider und Policy), wird diese Zeile übersprungen.
  - Der Dry-Run ruft den Translator bereits auf, damit der neue Text vor dem Schreiben sichtbar ist. Jeder Aufruf zählt gegen das Tagesbudget; `--force` übersetzt noch einmal und schreibt. Die Zeile wird nur geschrieben, wenn sie sich seit dem Lesen nicht geändert hat.
  - Anlass: Policy-1-Übersetzungen wie „Bulkhead U“ für „Schottentor U“ ließen sich bisher nur per Hand (`replace`) oder durch Unterdrücken korrigieren.

### 10. Stale-Schutz und Atomarität

Die API sucht Übersetzungen über den Hash des **aktuell** dargestellten deutschen Texts. Eine Übersetzung eines früheren Texts kann daher nicht passen.

`translations.en` der aktuellen Fassung gibt es nur, wenn Titel **und** Body vorhanden, nicht `suppressed` und eligible sind. Sonst fehlt `en` vollständig. Englischer Titel mit deutschem Body kommt nicht vor.

Ausnahme Aufzugstörungen (`kind = 'elevator'`): Ihr Titel ist in der Regel nur der Stationsname und geht daher nie an den Translator. `translations.en.title` ist dort der unveränderte deutsche Titel; über `en` entscheidet allein der Body.

History-Einträge haben je eine optionale Übersetzung. Ein History-Eintrag mit exakt dem aktuellen deutschen Text nutzt die aktuelle Übersetzung. Eine reine Zeitaktualisierung braucht deshalb keine eigene Übersetzung. Version 1 wird nur dann als eigener History-Text übersetzt, wenn sich der Text später tatsächlich geändert hat.

### 11. Öffentlicher Vertrag (additiv)

`Disruption` bekommt:

- `translations: { en?: { title, description, description_html, provenance } }`
- `translation_availability: { en: "available" | "unavailable" | "withdrawn" }`

Beide sind immer vorhanden. `withdrawn` heißt: Eine Übersetzung des aktuellen Texts existiert, wurde aber zurückgezogen. So kann das Frontend „fehlt“ und „zurückgezogen“ unterscheiden.

`DisruptionDetail.updates[]` bekommt `translations: { en?: { description, provenance } }`.

Es gibt kein `?lang=en`: Die deutschen Felder bleiben unverändert, und API-Caches bleiben sprachunabhängig. Derselbe Vertrag gilt über das gemeinsame Schema auch für `GET /v1/monitor/stations/{id}/disruptions`.

Die knappe Stationsanreicherung (ADR-0031) wird am deutschen Text entschieden. Dasselbe Suffix `(Stationsname)` wird an DE und EN angehängt. Stationsnamen gehen nie an den Translator.

Für „Report translation issue“ reichen Störungs-ID, Zielsprache, `provenance.provider`, `provenance.generated_at` und `description_changed_at`/`last_changed_at`. Die CLI findet die Zeilen über `show --disruption <public_id>`. Interne Hashes bleiben intern.

### 12. HTTP-Aufrufe und Fehlerverhalten

Alle Azure-Aufrufe laufen über `safe-http-client.ts` (ADR-0019): Host-Allowlist, Timeout `TRANSLATION_TIMEOUT_MS`, Byte-Deckel und **`maxRetries: 0`**. Ein Timeout kann beim Provider bereits verarbeitet und abgerechnet sein; ein späterer Lauf versucht den Cache-Miss erneut.

`safe-http-client.ts` wurde dafür additiv um `safeFetchWithOutcome` ergänzt. Es liefert den Fehlergrund und den HTTP-Status, weil der Job danach unterschiedlich handeln muss. `safeFetch` bleibt als Wrapper unverändert.

| Fall                                                                                                                                      | Verhalten                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 429, 5xx, Timeout, Netzwerk, 401/403, gesperrter Host, unbrauchbare Providerantwort (zu groß, nicht parsebar, falsche Anzahl/Zielsprache) | Lauf wird sauber beendet, nichts gespeichert, kein Fehler-Eintrag                                                               |
| 400 für einen Batch                                                                                                                       | jedes Item einmal einzeln, begrenzt und im Budget gezählt, um den Auslöser zu isolieren                                         |
| 400 für ein Einzel-Item oder Validierungsfehler des einzelnen Texts (Platzhalter, HTML-Struktur, leer)                                    | Eintrag in `translation_failures`; nach 3 Fehlschlägen 7 Tage Pause, damit ein „Poison“-Text nicht jeden Lauf Kosten verursacht |

In jedem Fall bleiben API und Importe unberührt, und das deutsche Original wird angezeigt.

### 13. Konfiguration und Kostenkontrolle

Die Werte heißen `TRANSLATION_*` und `AZURE_TRANSLATOR_*`; die Liste steht in `.env.example`. Sie werden von `platform/config/translation-config.ts` ausgewertet, das nie wirft.

Unvollständige oder ungültige Werte deaktivieren nur die Übersetzung und lassen weder API-Start noch Importe scheitern. Das ist bewusst anders als beim Fail-fast von `NOTIFY_TRANSPORT` (ADR-0022): Eine halb konfigurierte Übersetzung ist einfach keine Übersetzung.

Die Budgets werden vor jedem Request geprüft und sind hart:

- `TRANSLATION_MAX_CHARS_PER_RUN` gilt pro Lauf.
- `TRANSLATION_MAX_CHARS_PER_DAY` gilt pro UTC-Tag und wird in `translation_usage` **vor** jedem Request reserviert. Ein reines Laufbudget wäre beim 5-Minuten-Takt keine Tagesgrenze.

Die Planung (`budget-planner.ts`) folgt strikt der Priorität:

1. aktuelle Fassung aktiver Störungen
2. aktuelle Fassung beendeter Störungen
3. History, neueste zuerst

Titel und Body sind atomar. Beim ersten nicht passenden Unit endet der Lauf; der Rest bleibt für spätere Läufe.

`TRANSLATION_HISTORY_LOOKBACK_DAYS` (Default 30) begrenzt, wie weit nicht mehr aktive Inhalte gesucht werden. Die Kandidatensuche läuft so nie über das Archiv. Was in dieser Zeit wegen des Budgets nicht übersetzt wurde, bleibt deutsch.

### 14. Cache-Invalidierung

Der Job invalidiert den Response-Cache nicht. Neue Übersetzungen erscheinen bewusst verzögert nach Ablauf der kurzen TTL (`CACHE_TTL_DISRUPTIONS_SECONDS`, Default 30 s); bis dahin wird das korrekte deutsche Original gezeigt.

Schreibaktionen der Admin-CLI erhöhen gezielt die Namensräume `disruptions` und `monitor`, damit etwa ein `suppress` sofort wirkt. Sie sind selten, also ist die Invalidierung nicht breit.

Die API liest Übersetzungen unabhängig von `TRANSLATION_ENABLED`, weil API-Prozess und Job getrennt konfiguriert sein können.

## Konsequenzen

- Mehr Aufwand im Read-Path:
  - Die Liste braucht pro Seite eine zusätzliche Cache-Query. Nur bei Treffern kommen die Ursprungs-Query und der Watermark-Lookup dazu. Das ist konstant und kein N+1; ein Test prüft das.
  - Die Detailseite lädt zusätzlich die Version-IDs.
- Übersetzte Texte hängen hinter dem deutschen Original zurück, um bis zu einen Cronjob-Takt plus TTL.
- Stationsnamen im deutschen Fließtext: Seit Policy-Version 2 (Default) umschließt der Job im HTML-Body jedes ganze Vorkommen eines Stationsnamens aus `monitor_stations` (plus der Teile von Namen mit „/“, Mindestlänge 4) mit `<span class="notranslate">`; der Sanitizer entfernt die Hülle nach der Antwort wieder. Anlass: „Schottentor U“ kam als „Bulkhead U“ zurück (2026-11-19). Seit 2026-12-12 gilt das auch für Titel und History-Texte: Enthält ein solcher Klartext einen Stationsnamen, geht er escaped und mit denselben `notranslate`-Hüllen im HTML-Modus an den Translator und wird danach wieder zu Klartext (Tags entfernt, Entities dekodiert, Leerzeichen vor Satzzeichen entfernt). Er bleibt eine `text`-Übersetzung mit unverändertem `source_hash`; Texte ohne Stationsnamen gehen wie bisher im Text-Modus. Anlass: „U6: Neue Donau, kein Halt Richtung Floridsdorf“ kam als „U6: New Danube, …“ zurück (2026-11-30). Bestehende Übersetzungen (Policy 1) werden nach §6 nicht automatisch neu erzeugt; einzelne Zeilen lassen sich mit `pnpm db:translations retranslate` neu übersetzen (§9) oder mit `replace`/`suppress` korrigieren.
- Tests laufen nicht gegen Azure. Die Response-Fixtures folgen dem dokumentierten v3-Format.

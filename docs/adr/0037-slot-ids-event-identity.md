# ADR-0037: Slot-IDs, Ereignisidentität über Ursachen, Grouping-Key v2 und Reparatur vermischter Historien

- **Status**: Accepted
- **Datum**: 2026-09-27
- **Bezug**: [ADR-0015](./0015-duplicate-consolidation.md), [ADR-0024](./0024-external-id-reuse-and-disruption-identity.md), [ADR-0028](./0028-group-split.md), [ADR-0029](./0029-diverged-group-backfill.md), [ADR-0034](./0034-machine-translation-enrichment.md), [ADR-0035](./0035-disruption-lifecycle-member-state.md), Issue #27

## Kontext

Am 2026-09-27 zeigte Linie 18 viermal „Veranstaltung". Ein Eintrag hatte den Slug `18-fahrtbehinderung-wegen-rettungseinsatz-2026-09-2`, trug aber „Veranstaltung / Betrieb ab Schlachthausgasse" als Titel.

### Live-Befund

Geprüft an `api-next.öffi.at` (öffentliche API) und am öffentlichen WL-Feed `trafficInfoList?relatedLine=18`.

Versionsverlauf der kontaminierten Störung:

| Zeit (UTC) | Version | Inhalt                                       |
| ---------- | ------- | -------------------------------------------- |
| 12:30      | 1       | Fahrtbehinderung / wegen Rettungseinsatz     |
| 12:35      | 2       | Fahrtbehinderung / wegen Polizeieinsatz      |
| 12:50      | 3       | Fahrtbehinderung / wegen Polizeieinsatz      |
| 13:00:02   | 4       | Veranstaltung / Betrieb ab Schlachthausgasse |

- Die Kategorie blieb durchgehend 3 („Störung Kurz").
- Die aggregierte `start_time` blieb durchgehend 12:29:14.
- Mitglieder sind `R3607-118` (Ernst-Happel-Stadion) und `R2750-118` (Stadionbad).

### Ursache 1: `R<rbl>-<LineID>` ist ein Slot, keine Ereignis-ID

Die automatischen Haltestellenmeldungen heißen `R<RBL>-<LineID>`. Beispiel: `R3607-118` steht für RBL 3607 auf LineID 118, also Linie 18 laut `linien.csv`. Für Linie 25 lautet der Suffix entsprechend `-125`.

Der Name bezeichnet also „diese Haltestelle auf dieser Linie". Jedes neue Ereignis dort verwendet ihn wieder. ADR-0015 hatte den Suffix noch als Ereignis-ID gedeutet; das ist hiermit korrigiert.

### Ursache 2: Die Kontinuitätsprüfung erzwang bei gleicher Kategorie „Fortsetzung"

`assessExternalIdContinuity` (ADR-0024) wertete eine unveränderte Kategorie immer als dasselbe Ereignis. WL führt aber fast jede akute Meldung in Kategorie 3. Die Regel hat die Vermischung damit nicht verhindert, sondern ermöglicht.

Die Integrationstests zu ADR-0024 benutzten erfundene Kategorie-IDs (10→11, 20→21) und deckten den realen Fall deshalb nie ab.

### Ursache 3: Der Kill-Group-Check (ADR-0028) greift hier nicht

- Er überspringt Gruppen mit nur einem Mitglied.
- Wechseln alle Mitglieder gleichzeitig, bleibt nur ein Schlüssel übrig und es gibt nichts zu trennen.

### Warum viermal „Veranstaltung"

- 1 Eintrag ist die geplante News-Vorankündigung `N20260903-6173` und legitim.
- 3 Einträge kommen aus `trafficInfoList`, als Slot-Meldungen in drei Textvarianten:
  - „…Schlachthausgasse >"
  - „…Schlachthausgasse"
  - „Fahrtbehinderung / Veranstaltung"
- Der Grouping-Key war ein exakter Hash.
- Die offizielle Sammelmeldung `I20260927-0011` (Kategorie 2 ohne `resumeTime`) überspringt der Import bewusst (`mapping.ts`).

### Weitere Fälle

Ein Scan von 1882 WL-Störungen seit 01.09. ergab etwa 20 echte Ursachenwechsel, zum Beispiel:

- `9-verspaetung-schadhaftes-fahrzeug-2026-09` → Falschparker
- `44-…-polizeieinsatz-2026-09` → Schadhafter Zug
- `1-rettungseinsatz-…`, `74a-bauarbeiten-…` → Veranstaltung

## Entscheidung

### 1. Ereignisidentität aus der Ursache im Text

Neu ist `domain/event-cause.ts`.

**Feingranulare Ursachen.** `rescue`, `police`, `fire`, `accident`, `obstruction`, `event`, `demonstration`, `construction`, `vehicle`, `power`, `overhead_line`, `signal`, `switch`, `track`, `water`, `weather`, `contamination`.

- Verträglich ist nur, was in einer ausdrücklichen Synonymliste steht. Beispiele: Verkehrsunfall = Fremder Verkehrsunfall = Fremdunfall; Falschparker = PKW im Gleis.
- Es gibt keine Oberfamilien. Rettungs-, Polizei- und Feuerwehreinsatz sowie Verkehrsunfall sind verschiedene Ereignisse.

**Der Titel ist maßgeblich.** Die Beschreibung zählt nur, wenn der Titel keine Ursache nennt. Eine Beschreibung, die das Vorereignis noch erwähnt, überdeckt so keinen Wechsel.

**Generische Wörter liefern kein Signal**, etwa „Betriebsstörung", „Verspätung", „Züge halten" oder „Betrieb ab". Das Ergebnis ist dann `unknown`.

**`assessEventIdentity`** liefert:

| Ergebnis    | Bedingung                                                                                                   |
| ----------- | ----------------------------------------------------------------------------------------------------------- |
| `different` | Beide Seiten nennen Ursachen und diese sind disjunkt, **oder** beide nennen Linien und diese sind disjunkt. |
| `same`      | Beide Seiten nennen Ursachen und mindestens eine ist gemeinsam.                                             |
| `unknown`   | sonst                                                                                                       |

### 2. Neue Kontinuitätsregeln (`external-id-continuity.ts`)

Geprüft wird in dieser Reihenfolge:

1. Die Störung ist bereits `deleted` → neues Ereignis. Diese harte Regel galt schon bisher.
2. **Bestätigte Abwesenheit** → neues Ereignis, auch bei identischem Text.
   - „Bestätigt" heißt: Die bestehende Presence-State-Machine (ADR-0035, `planMemberPresence`) hat das Mitglied als `absent` markiert.
   - Das setzt zwei aufeinanderfolgende Snapshots voraus, die der Deletion-Guard akzeptiert hat und in denen der Slot fehlte.
   - Blockierte, fehlgeschlagene oder ausgefallene Importe verändern diesen Zustand nicht. Ein Ausfall auf unserer Seite oder beim Provider kann also nie eine Abwesenheit vortäuschen.
   - Es gibt keine zweite „missing"-Definition.
3. Der Inhalt ist unverändert → Fortsetzung. „Inhalt" umfasst Titel, Beschreibung **und** die Linienmenge der Meldung (`hasMemberContentChanged`; Reihenfolge und Duplikate zählen nicht). Sonst würde ein Slot mit gleichem Text, aber disjunkten Linien Regel 4 nie erreichen.
4. Die Identität ist `different` → neues Ereignis. Das ist Fall 18: Der Slot wird durchgehend gesehen, aber die Ursache wechselt.
5. Sonst gilt Fortsetzung.

**Nicht mehr entscheidend:**

- die Kategorie
- das Alter des Inhalts (`staleGap` über `last_changed_at`)
- die Zeit seit der letzten Sichtung
- eine überschrittene Provider-Endzeit allein, denn ein weiter gelieferter Slot kann verlängert oder korrigiert worden sein

Ein erkannter Bruch nutzt den bestehenden ADR-0024-Pfad: Die alte `ExternalReference` wird retiriert, eine neue Störung mit eigenem Slug entsteht und die alte Historie bleibt unverändert.

**Inhalt pro Mitglied.** Die Migration `20260927150000_disruption_member_state_content` ergänzt `disruption_member_state.title`, `description` und `line_names`. Verglichen wird der Slot mit seinem **eigenen** letzten Inhalt, nicht mit dem „last writer wins"-Titel der Gruppe.

Für Altbestand ohne diese Spalten dient der Text der Störung als Ersatz, aber nur, wenn der persistierte Key des Mitglieds gleich dem Key der Störung ist. Der Key hasht den Text, die Gleichheit belegt also, dass das Mitglied genau diesen Text trug. Sonst gibt es kein Identitätssignal.

### 3. Grouping-Key v2, bewusst konservativ

`computeGroupingKey` trimmt jetzt zeilenweise, fasst Whitespace zusammen und entfernt `<`/`>` an Zeilenrändern. Der Key trägt das Präfix `v2:`. Der Content-Hash bleibt unverändert, damit keine neuen Versionen entstehen.

**Keine semantische Zusammenführung.** „Fahrtbehinderung / Veranstaltung" und „Veranstaltung / Betrieb ab …" bleiben getrennt.

- **Bekannter Restfall:** Linie 18 zeigt dadurch weiterhin zwei akute Einträge plus die Vorankündigung.
- Das ist gewollt: lieber zwei ähnliche Meldungen als fälschlich verschmolzene Auswirkungen.
- Nachtrag: [ADR-0040](./0040-related-disruptions.md) verknüpft solche Meldungen in der API (`related`), ohne sie zusammenzuführen.

**Legacy-Keys werden nie still verworfen.**

- `parseGroupingKey` unterscheidet `v2` und `legacy`. Verglichen wird nur innerhalb einer Version.
- Gibt es v2-Mitglieder, werden nur diese verglichen. Legacy-Mitglieder bleiben unangetastet und werden ausgewiesen (`findDivergedGroups`: Status `legacy-keys`).
- Reine Legacy-Gruppen werden untereinander verglichen, wie bisher.

**Übergang.**

- Aktive Gruppen heilen sich selbst: Der Resync ohne Inhaltsänderung schreibt `disruptions.grouping_key` neu, ohne neue Version.
- Historische und inaktive Datensätze stellt die einmalige CLI `db:backfill-grouping-key-v2` um (Dry-Run per Default, `--force`, beide WL-Locks).
  - Sie berechnet v2 für jede Störung aus den gespeicherten Feldern.
  - Ein Mitglied erhält v2 nur, wenn sein Legacy-Key dem der Störung entspricht. Alle anderen bleiben ausdrücklich `legacy` und werden gezählt.

**Kein Titel-Flip.** Gruppen können jetzt Mitglieder mit leicht verschiedenem Rohtext enthalten. `pickGroupRepresentative` schreibt den Inhalt deshalb einmal pro Gruppe:

- bevorzugt den Rohtext, der bereits gespeichert ist;
- sonst den Text der kleinsten External-ID.

Das gilt in allen Schreibpfaden: bekannte Mitglieder, Attach, neue Gruppe, Split.

### 4. Reparatur bereits vermischter Historien

**Report (`db:report-contaminated-disruptions`).**

- Nur lesend: `READ ONLY`-Transaktion, kein `--force`.
- `planHistorySplit` sucht über die Versionen die erste Version, deren Ursache sich vom laufenden Segment unterscheidet.
- Pro Kandidat zeigt der Report:
  - `public_id` und Divergenzzeitpunkt (`valid_from`, `import_run_id`)
  - erkannte Segmente, Versionen vor und nach dem Schnitt
  - alle Mitglieder inklusive retirierter, mit Key-Version, Presence und Inhalt
  - die geplante neue `public_id`
  - die zu verschiebenden External-IDs, jeweils mit Begründung: eigener Inhalt, oder heuristisch „nach dem Schnitt noch gesehen"
  - den letzten Import-Lauf vor dem Schnitt
  - redaktionelle Hinweise auf den Slug
  - einen fertigen Rewind-Befehl **ohne** `--force`
- Alternierende Historien, bei denen eine Ursache wiederkehrt, werden zur manuellen Prüfung markiert.

**`db:rewind-contaminated-disruption --split-off`.** Die Versionen nach dem Schnitt werden in eine neue Störung **verschoben**, nicht gelöscht. Sie behält dann einen eigenen Slug und eine eigene Historie. Pro Lauf gibt es einen Schnitt; mehrfach vermischte Historien werden iterativ bereinigt, das heißt: danach erneut scannen.

Die Referenz-Inventur war Vorbedingung. Sie wurde anhand der Migrationen und des Codes verifiziert:

| Referenz                                              | Art                                          | Umgang                                                                                                                                                                                    |
| ----------------------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `disruption_versions.disruption_id`                   | FK → `disruptions`                           | wird umgehängt und ab 1 neu nummeriert                                                                                                                                                    |
| `translation_watermarks.first_eligible_version_id`    | vergleicht **Versions-IDs**                  | Verschieben behält die IDs, die Übersetzungsberechtigung bleibt gleich. Kopieren hätte neue IDs erzeugt und historische Texte übersetzungsberechtigt gemacht (ADR-0034, „nur neue Daten") |
| Read-Pfad `updates[]`, `translations.ref`             | Versions-ID bzw. Fenster pro `disruption_id` | IDs bleiben gleich, Fenster werden pro Störung neu berechnet                                                                                                                              |
| `text-origins.ts`, `translate-disruptions.ts`         | Fenster über `(disruption_id, version_no)`   | pro Störung neu berechnet, gewollt                                                                                                                                                        |
| `translation_cache` / `translation_failures`          | Text-Hash                                    | unabhängig                                                                                                                                                                                |
| `disruption_media`                                    | FK, CASCADE                                  | Medien, auf die die verschobenen Versionen verweisen, werden zur neuen Störung **kopiert**                                                                                                |
| `disruption_impacts`                                  | FK                                           | die aktuellen Impacts werden zur neuen Störung kopiert; die alte behält ihre bzw. `--related-lines`                                                                                       |
| `disruption_confirmations`                            | FK, kurzes Dedup-Fenster                     | bleiben an der alten Störung                                                                                                                                                              |
| `disruption_redirects`, `legacy_disruption_platforms` | FK                                           | unberührt; der alte Slug behält seine Bedeutung, es gibt keinen Redirect                                                                                                                  |
| `editorial_notices` (Scope `disruption`)              | `scope_id` = `public_id`                     | bleiben am alten Slug; der Report listet sie zur Prüfung                                                                                                                                  |
| `notification_state.key`                              | Quell- und Fehler-Signaturen                 | kein Störungsbezug                                                                                                                                                                        |
| Feed-GUID                                             | Link pro `public_id`                         | die neue Störung wird ein neues Item                                                                                                                                                      |

**Invariante für die Member-Zeitachsen.** `T_cut` ist das `valid_from` der ersten verschobenen Version.

- **Alter Ref:**
  - `first_seen_at` bleibt unverändert.
  - `retired_at` = `T_cut`.
  - `last_seen_at` = letzter erfolgreicher Import-Lauf derselben Quelle vor `T_cut`, sonst `valid_from` der behaltenen Version (dann als approximiert ausgewiesen).
  - Der Member-State wird aus der behaltenen Version rekonstruiert, mit `is_present = false` ab `T_cut`.
- **Neuer Ref:**
  - `first_seen_at` = `T_cut`, **nie** das ursprüngliche.
  - `last_seen_at`, Key und Member-State werden übernommen, denn sie beschreiben schon das spätere Ereignis.

Die alte Störung endet bei `T_cut`, wenn ihr kein aktives Mitglied bleibt. Die Funktion ist idempotent: Ein Wiederholungslauf findet nur den eigenen Deleted-Snapshot und verschiebt nichts.

### 5. Issue #27

Der Fehler („bind message has 57217 parameter formats") ist behoben (JOIN statt `IN (...)`); das Issue ist geschlossen.

Es gibt keinen weiteren Fix, aber zwei neue Regressionstests:

- Die maximale Bind-Parameter-Anzahl ist bei 3 und 30 Störungen gleich. Geprüft werden `findDivergedGroups`, `findContaminatedDisruptions` und der Backfill.
- Ein separater Scale-Test (`RUN_SCALE_TESTS=1`) läuft mit 70.000 Störungen.

## Konsequenzen

- Ein reiner Ursachenwechsel am Slot ergibt eine neue Störung; ein reiner Textwechsel ohne erkennbare Ursache nicht.
- **Grenzfälle:**
  - „unknown → unknown" am durchgehend beobachteten Slot bleibt dieselbe Störung.
  - Zwei Ereignisse **gleicher** Ursache am durchgehend beobachteten Slot ebenso.
  - Die Stichwortliste ist Heuristik und wird nur mit realen Feed-Beispielen erweitert.
- Pro Mitglied werden Titel, Beschreibung und Linien gespeichert: drei zusätzliche, nullable Spalten.
- **Manuelle Schritte nach dem Deploy:**
  1. `migrate.js` ausführen.
  2. Backfill-Dry-Run.
  3. Backfill mit `--force`.
  4. Report-Dry-Run; danach pro Fall entscheiden.
- **Weiter unverändert und bekannt:**
  - Kill-Group-Splits hängen Refs weiterhin um, statt sie zu retirieren.
  - Die Konsolidierung verschiebt auch retirierte Refs einer gelöschten Duplikat-Störung.
- **Nicht rekonstruierbar:** Rohpayloads werden nicht archiviert, der WL-Zustand vor einem Wechsel ist daher nicht beweisbar. Die Fixtures unterscheiden deshalb „beobachtet" und „rekonstruiert" (`tests/integration/fixtures/README.md`).

## Alternativen

- **Oberfamilien** wie „Einsatz" oder „Unfall/Einsatz": verworfen, weil dadurch am selben Slot der nächste Identitätsfehler entstünde.
- **Zeitlücke über `last_seen_at`**: verworfen, weil fehlende Importe eine Abwesenheit vortäuschen würden.
- **Semantische Bündelung nach Linie + Ursache + Zeitfenster**: verworfen, weil gleichzeitige, unabhängige Ereignisse verschmelzen würden.
- **Versionen kopieren statt verschieben**: verworfen wegen der Watermark-Semantik (siehe Inventur).

## Nachtrag (2026-12-04): Wortschatz aus der Einzelanalyse

Die Einzelanalyse aller Meldungen vom 2026-08-29 bis 2026-12-03 (Bericht „Einzelanalyse 6 Monate“ vom 2026-12-04) ergab 1.129 akute Meldungen ohne erkannte Ursache. Deshalb hingen 214 Haltestellenhinweise nicht an einer Meldung, die gleichzeitig lief. Neu erkannt werden, jeweils mit echten Titeln aus dem Feed als Tests:

- **Bestehende Ursachen, neue Wörter:**
  - `weather`: „Aktuelle Wetterlage“, „Witterung“
  - `overhead_line`: „Beschädigte Oberleitung“, „Oberleitungsgebr“, „Gegenstände auf der Oberleitung“
  - `obstruction`: „Schadhafter Pkw/Lkw“ (ein fremdes Fahrzeug, kein eigenes wie bei `vehicle`), „Gegenstände im Gleis / auf der Fahrbahn“, „Tiere im Gleis“
  - `signal`: „Stellwerksstörung“
- **Neue Ursachen:**
  - `traffic`: „Verkehrsüberlastung“, „Verkehrsstörung“
  - `level_crossing`: „Störung an einem Bahnübergang“, „Bahnschranken“
  - `gas`: „Gasrohrgebrechen“
  - `vandalism`: „Vandalismus“

Die neuen Ursachen erscheinen in `related[].shared_causes`. Die Liste der möglichen Werte wird dadurch länger, das ist eine additive Änderung. Das Frontend wertet die Werte nicht aus.

„Betriebsstörung“ und „Verspätungen“ bleiben wie bisher ohne Ursache. Sie sagen nichts darüber, was passiert ist.

Nachgerechnet mit dem Export: Meldungen ohne erkannte Ursache sinken von 1.129 auf 405, davon sind 277 „Betriebsstörung“ und „Verspätungen“. Nicht zugeordnete Haltestellenhinweise trotz laufender Meldung sinken von 214 auf 113. Der Rest sind echt verschiedene Ursachen oder Tippfehler im Feed („Rettungseinatz“).

Nebenwirkung auf das Zusammenführen gleichzeitiger Hinweise (Nachtrag 2026-12-02 zu ADR-0015): Texte mit einer der neuen Ursachen gelten nicht mehr als lang laufend. Gleichlautende Hinweise wie „Fahrtbehinderung / wegen Witterung“ werden deshalb nur noch im Zeitfenster zusammengeführt, wie andere akute Texte auch.

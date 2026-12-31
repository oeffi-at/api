# ADR-0015: Nachträgliche Zusammenführung duplizierter Störungen

- **Status**: Accepted
- **Datum**: 2026-08-29

## Kontext

Beobachtung im Frontend nach der Übernahme der Altdaten:
„Störungsduplikate". Verifiziert an der Live-API (`api-next.öffi.at`, 181 aktive Meldungen):
13 Zeilen sind redundant, größte Gruppen 8× „Bauarbeiten / Betrieb ab Inzersdorf Lokalbahn"
und 6× „Gleisbauarbeiten / kein Betrieb". Drei davon im Detail abgerufen — Titel,
Beschreibung, `start_time`, `end_time`, Kategorie und betroffene Linie (`LB`) sind
**vollständig identisch**, nur die `id` unterscheidet sich.

Ursache liegt im Feed und ist keine Fehlfunktion: Wiener Linien liefert **einen POI je
betroffener Haltestelle** für dasselbe Ereignis. Aus dem Live-Feed:

```
R1748-399  'Gleisbauarbeiten\nkein Betrieb'                 prio 1  owner WL  cat 3  stops [1748]
R1718-399  'Bauarbeiten\nBetrieb ab Inzersdorf Lokalbahn'   prio 1  owner WL  cat 3  stops [1718]
R1717-399  … (14 POIs insgesamt, Suffix -399 = Ereignis, R<n> = Haltestelle)
```

Alle 14 haben denselben `grouping_key` (`computeGroupingKey` hasht Kategorie, WL-`priority`,
`owner`, Titel, Beschreibung, `deleted` — siehe `domain/content-hash.ts`) und dieselbe
`time.start`. `planGrouping` **hätte** sie zusammengefasst, wenn sie gemeinsam als neue
Einträge angekommen wären.

Warum sie es trotzdem nicht sind: `planGrouping` (`domain/grouping.ts`) clustert
ausschließlich `newEntries` — Feed-Einträge **ohne** passende `external_reference`. Bereits
persistierte Störungen dienen nur als _Anhängeziel_, werden aber nie untereinander
zusammengeführt. Da jeder der 14 POIs seine eigene `external_reference` besitzt, werden sie
bei jedem Tick als `knownEntries` einzeln wiedererkannt und aktualisiert; die Gruppierung
sieht sie nie wieder. **Einmal getrennt = dauerhaft getrennt.**

Wie sie überhaupt getrennt entstanden sind, ist ebenfalls geklärt und **kein
Migrationsfehler**: Legacy selbst hatte diese Zeilen nie gruppiert (`group IS NULL`), und
`legacy-migration/legacy-mysql-source.ts`s `streamStandaloneRawRows` portiert genau diesen
Zustand bewusst 1:1 (`WHERE ti.category IN (-1,13296) OR ti.\`group\` IS NULL OR g.id IS NULL`).
Nachweis über `first_seen_at`: 2026-08-25T22:05:21…:29, im Sekundentakt gestaffelt — das
Insert-Muster der Legacy-MySQL-Zeilen, nicht das eines Import-Ticks (dessen Zeilen tragen
alle denselben Zeitstempel).

Legacy hatte für genau diesen Fall einen Reparaturschritt: das nachträgliche Re-Hashen
bereits persistierter Zeilen („kill group", `merge_traffic_infos.php` Schritt 1). Der Rebuild
hat ihn **ausdrücklich nicht portiert** — `domain/grouping.ts`s Modul-Kommentar hält fest:
„There is deliberately no direct analog to that legacy step here."

## Entscheidungen

### 1. Der Schritt wird doch portiert

Diese ADR kehrt die dokumentierte Entscheidung aus `domain/grouping.ts` um. Begründung: die
ursprüngliche Annahme war, dass der kanonische Datenmodell-Ansatz (Disruption _ist_ die
Gruppe, Mitgliedschaft als append-only `ExternalReference`) Nachkorrekturen überflüssig macht.
Das stimmt für Inhaltsdivergenz _innerhalb_ einer Gruppe — es stimmt aber nicht für Zeilen,
die **vor** ihrer ersten Gruppierungsentscheidung schon getrennt existierten. Für diesen Fall
gibt es im neuen Modell bisher keinerlei Korrekturpfad, und ohne ihn bleibt jede einmal
entstandene Aufspaltung dauerhaft sichtbar.

### 2. Prädikat identisch zu `planGrouping`, nicht neu erfunden

`planConsolidation` (`domain/duplicate-consolidation.ts`) clustert nach gleichem
`grouping_key` **und** Startzeiten, die innerhalb `DEFAULT_GROUPING_WINDOW_SECONDS` (1800 s)
_verkettet_ liegen — dieselbe Kettenregel, die `planGrouping` auf eine Folge neuer Einträge
anwendet, nicht paarweise gegen den ersten. `null`-Startzeiten werden wie dort auf 0
abgebildet.

Damit gilt die Invariante: _nach jedem Import existieren keine zwei aktiven Störungen im
Scope, die `planGrouping` zusammengefasst hätte._ Zwei Regeln, die auseinanderdriften könnten,
gibt es nicht — beide Aufrufer (Import-Hook und CLI) rufen dieselbe Funktion.

### 3. Älteste `id` wird kanonisch, alle anderen Slugs leiten per 301 weiter

Die kleinste `id` gewinnt: ihr Slug existiert am längsten und ist am ehesten bereits
indexiert oder geteilt worden. Das spiegelt zugleich `planGrouping`s „erste passende Gruppe
gewinnt"-Reihenfolge, statt eine zweite Konvention einzuführen.

Die Slugs der zusammengeführten Zeilen gehen **nicht** verloren: für jede wird ein
`disruption_redirects`-Eintrag angelegt, der auf die kanonische Störung zeigt.
`GET /v1/disruptions/{alter-slug}` antwortet damit weiterhin mit **301** statt 404 — der
bestehende Mechanismus aus ADR-0007, dessen `legacy_id` eine formatfreie Text-Spalte ist und
deshalb einen Slug genauso aufnimmt wie eine numerische Legacy-Id. Bereits existierende
Redirects auf ein Duplikat werden mitgezogen.

### 4. `confirmation_count` wird summiert, nicht verworfen

Bestätigungen der Duplikate werden auf die kanonische Zeile aufaddiert. Nach ADR-0012 ist der
Zähler rein anzeigend und beeinflusst weder Status noch Sichtbarkeit; die Summe ist die
ehrlichere Übertragung, weil sich alle Bestätigungen auf dasselbe reale Ereignis bezogen.

### 5. Durch denselben Deletion-Guard abgesichert

Die Konsolidierung löscht Zeilen und ist damit derselben Klasse von Risiko ausgesetzt wie die
Beendigung fehlender Meldungen. Sie nutzt deshalb `isDeletionSafe` aus
`domain/deletion-guard.ts` wieder (dessen Signatur `totalActiveBefore`/`wouldDeleteCount`
exakt passt): ein fehlerhafter Feed, der plötzlich viele Einträge gleich hashen lässt, darf
den aktiven Bestand nicht auf eine Handvoll Zeilen kollabieren. Greift der Guard, wird
**nichts** zusammengeführt und der Grund wie beim Löschschutz als `stale` zurückgemeldet,
nicht geworfen.

### 6. Nur für gruppierte Quellen

Läuft ausschließlich, wenn `applyGrouping === true` — also für den Wiener-Linien-
`trafficInfoList`. News- und Aufzugsmeldungen sind laut
`providers/wiener-linien/mapping.ts` bewusst je eigene atomare Störungen; dort wäre ein
gemeinsamer `grouping_key` erwartbar und kein Defekt. ÖBB gruppiert ebenfalls nicht.

### 7. Zwei Aufrufer, ein Regelwerk

- **Import-Hook**: am Ende von `importDisruptionsBatch`, in derselben Transaktion, **nach**
  der Beendigung fehlender Meldungen (vorher könnte eine Zeile zusammengeführt werden, die
  ohnehin gleich als beendet markiert wird). Ergebnis als `merged` in `ImportBatchResult`,
  wird über das bestehende `logger.info({ source, ...result })` mitgeloggt.
- **CLI** `pnpm db:merge-duplicate-disruptions`: räumt den Altbestand auf, den der Hook nicht
  rückwirkend sieht. Dry-Run ist Default und als abgebrochene Transaktion umgesetzt, damit er
  exakt denselben Code ausführt wie der Ernstfall.

## Konsequenzen

- Die Duplikate aus dem Feed verschwinden dauerhaft, ohne dass der Feed-Import selbst
  Wiener-Linien-spezifisches Wissen (etwa das `-399`-Ereignis-Suffix in `info.name`) braucht —
  das Prädikat bleibt providerunabhängig.
- Selbststabilisierend: nach dem Merge zeigen alle `external_reference`s der zusammengeführten
  POIs auf dieselbe Zeile. Der nächste Tick behandelt sie als `knownEntries` → dieselbe
  Störung → „unchanged". Es entsteht keine neue Aufspaltung.
- `domain/grouping.ts`s Modul-Kommentar wird um einen Verweis auf diese ADR ergänzt, damit die
  dort dokumentierte Gegenentscheidung nicht weiter als aktuell gelesen wird.
- Preis: der Import macht pro Lauf eine zusätzliche Abfrage über die aktiven Störungen im
  Scope (aktuell ~180 Zeilen) plus die Merge-Schreibvorgänge. Vernachlässigbar gegenüber dem
  Feed-Abruf selbst.

## Nachtrag (2026-09-27): Der Suffix ist die LineID — siehe ADR-0037

Die Deutung „`R<Haltestellen-ID>-<Ereignis-Suffix>`" ist korrigiert. Der Suffix ist die WL-LineID, etwa `-118` für Linie 18 und `-125` für Linie 25. `R<rbl>-<LineID>` ist damit ein Slot pro Haltestelle und Linie und wird für jedes neue Ereignis dort wiederverwendet.

Außerdem normalisiert der Grouping-Key jetzt Whitespace sowie `<`/`>` an Zeilenrändern (v2). Varianten wie „…Schlachthausgasse >" und „…Schlachthausgasse" werden dadurch gebündelt. Unterschiedliche Formulierungen bleiben bewusst getrennt.

## Nachtrag 2026-12-02: gleichzeitig laufende Haltestellenhinweise

Am 2026-12-02 waren die 26E-Hinweise „Busse halten / Hoßplatz 11“, „Satzingerweg 41“ und „Bessemerstraße 1-3“ doppelt aktiv. Die eine Zeile lief seit 00:00 Uhr (Wiener Zeit), die andere seit 14:46, mit gleichem Text und gleicher Linie. Laut Datenbank haben die Wiener Linien die Hinweise um 14:46 an denselben Haltestellen unter einer neuen Ereignisnummer neu ausgegeben: `R2380-626` neben `R2380-627`, ebenso R2378 und R2379. Die alten Slots liefen bis Mitternacht, seit 2026-12-03 sind nur noch die neuen aktiv. Die neuen Slots waren neue Einträge. `planGrouping` hängte sie nicht an die bestehende Zeile, weil deren Beginn um 00:00 lag, und die Zusammenführung trennte sie über das 30-Minuten-Fenster. Das Frontend zeigte die neuen Zeilen als akute Ereignisse an, weil sie frisch waren. Die Historie seit September (`…-2026-09-2`) endete damit, und die Fortsetzung läuft unter einem neuen Slug (`…-2026-12-02`).

**Zusätzliche Regel** (`sameRunningStopNotice` in `domain/duplicate-consolidation.ts`): Zwei aktive Haltestellenhinweise ([ADR-0044](./0044-stop-notice-events.md)) werden auch außerhalb des Zeitfensters zusammengeführt, wenn alle drei Bedingungen gelten:

- Sie haben denselben `grouping_key`, also denselben Text.
- Sie gehören zu derselben Liniengruppe, und die ist nicht leer.
- Ihre angekündigten Zeitfenster (`start_time` bis `end_time`) sind beide bekannt und überschneiden sich. Ohne angekündigtes Ende gilt die Regel nicht, denn dann ist nur belegt, dass keiner der beiden Hinweise beendet ist, nicht dass sie gleichzeitig laufen.

Die Regel gilt nur für Texte ohne akute Ursache, also für Texte ohne erkannte Ursache oder nur mit der Ursache Bauarbeiten (`isLongRunningNoticeText`). Grund dafür ist eine Nachprüfung mit den Daten vom 2026-10-01 bis 2026-12-03, rund 5700 Meldungen. Ohne diese Einschränkung hätte die Regel 41 weitere Zeilen zusammengelegt. Alle 41 waren akute Texte wie „Fahrtbehinderung / Falschparker“ oder „… wegen Rettungseinsatz“ auf derselben Linie, die eine Stunde oder mehr auseinanderlagen. Teils war das ein Vorfall auf weiteren Anzeigern, teils ein zweiter Vorfall mit gleichem Wortlaut. Ein neuer akuter Vorfall muss als frische Zeile sichtbar bleiben. Mit der Einschränkung bleibt ein einziger zusätzlicher Fall: „Schadhafter Lkw / Betrieb ab Maroltingergasse“ (46, 18.10.). Beide Zeilen hatten dasselbe Ende, es war also ein Vorfall.

Eine zweite Nachprüfung lief über `disruption_versions` aller Haltestellenhinweise, einschließlich der Art `construction`, mit den Zeiten, die zur jeweiligen Version galten. Der Zeitraum war derselbe, rund 160 000 Versionen. Die eingeschränkte Regel legt darin genau vier zusätzliche Zeilen zusammen: die drei 26E-Hinweise vom 2026-12-02 und „Schadhafter Lkw“ (46). Ohne die Einschränkung wären es 48 gewesen. Bauarbeiten-Hinweise kamen in keinem Fall dazu, denn ihre täglichen Neuausgaben laufen nie gleichzeitig.

Maßgeblich sind die angekündigten Fenster zum Zeitpunkt des Imports. Verlängern die Wiener Linien später nur einen der beiden Hinweise, bleibt die Zusammenführung bestehen. Beide Slots hängen dann an einer Zeile, deren Zeiten wie bei jeder gruppierten Zeile aus ihren Mitgliedern gebildet werden ([ADR-0035](./0035-disruption-lifecycle-member-state.md)).

Die Regel gilt zusätzlich zur Kettenregel. Sie greift über Union-Find auch transitiv in eine bestehende Kette.

Unverändert gilt:

- Die älteste `id` wird kanonisch.
- Für alle anderen Slugs gibt es 301-Weiterleitungen.
- Der Deletion Guard bleibt bestehen.

Andere Meldungsarten bleiben bei der Kettenregel. Zwei getrennte Wartungsfenster („Südtiroler Platz“) überschneiden sich nicht und bleiben deshalb getrennt.

Der Import wendet die Regel bei jedem gruppierten Lauf an. Den Altbestand erfasst `merge-duplicate-disruptions`; die CLI startet als Dry-Run.

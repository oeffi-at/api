# ADR-0024: Wiederverwendete externe IDs lassen eine Störung mehrere unzusammenhängende Ereignisse repräsentieren

- **Status**: Accepted
- **Datum**: 2026-09-11 (Entscheidung/Umsetzung: 2026-09-18)

## Kontext

Meldung anhand zweier Live-URLs auf `wien.öffi.at`: „Duplizierte Meldungen" und
„merkwürdige Historien" auf Störungsdetailseiten, u. a.
`/stoerung/43-gleisbauarbeiten-benutzen-sie-die-linie-2026-08-45`.

Verifiziert an der Live-API (`GET https://api-next.öffi.at/v1/disruptions/43-gleisbauarbeiten-benutzen-sie-die-linie-2026-08-45`,
Status 200): Der aktuelle Titel dieser einen Störung lautet „Fahrtbehinderung / Verkehrsunfall"
(Linie 71, Stand 11.09.2026), ihr `updates[]`-Verlauf enthält aber **drei fachlich
unzusammenhängende reale Ereignisse** unter derselben ID/demselben Slug:

1. 29.08.2026: „Gleisbauarbeiten / Benutzen Sie die Linie 43A" (Gleisbauarbeiten)
2. 01.09.2026, 04:40–05:35 (im 5-Minuten-Takt wiederholt): „Fahrtbehinderung wegen
   Stromstörung" / „Stromstörung Betrieb ab Hernals, Wattgasse" / „Derzeit längere
   Wartezeiten" (Stromstörung)
3. ab 08.09.2026, 16:25 (im 5-Minuten-Takt wiederholt bis mindestens 11.09.2026): „Fahrtbehinderung
   / Verkehrsunfall" (Verkehrsunfall)

Die im 5-Minuten-Takt wiederholten, inhaltlich identischen Einträge innerhalb jedes der drei
Blöcke sind ein **separates, bereits behobenes** Problem (Versions-Rauschen durch nicht
aggregierte `startTime`/`endTime`/`resumeTime` innerhalb eines gruppierten
Wiener-Linien-Ereignisses — siehe `aggregateGroupTimes`/`withAggregatedTimes` in
`disruptions-repository.ts`). Diese ADR behandelt
ausschließlich die **zweite** Beobachtung: drei erkennbar verschiedene Ereignisse unter einer ID.

### Ursache

`providers/wiener-linien/mapping.ts:196` übernimmt Wiener Linien' eigenes, freies
`trafficInfo.name`-Feld (z. B. `"R1748-399"`, siehe ADR-0015) unverändert als `external_id`.
Der Abgleich läuft über den eindeutigen Schlüssel
`external_references(entity_type, provider_id, external_id)`
(`disruptions-repository.ts:1082-1104`): Jeder Feed-Eintrag, dessen `external_id` bereits eine
Zeile besitzt, wird als „known entry" behandelt und aktualisiert die bestehende Störung
**bedingungslos in-place** (`:1145-1174` → `upsertDisruptionContent`, `:278-439`) — ohne jede
Prüfung, ob der neue Inhalt fachlich noch zum bisherigen Verlauf passt.

Wiener Linien verwendet `name` offenbar nicht als dauerhaft eindeutige Ereignis-ID, sondern als
wiederverwendbaren Bezeichner: Nach Abschluss eines Ereignisses (Gleisbauarbeiten am 29.08.) wird
derselbe `name`-Wert Tage später für ein völlig anderes, unabhängiges Ereignis (Stromstörung am
01.09., dann Verkehrsunfall ab 08.09.) neu vergeben. `oeffi-api` erkennt diesen Bruch nicht und
hängt jedes neue Ereignis einfach an die alte Störungszeile — samt deren Slug/URL — an.

### Abgrenzung zu ADR-0015

Dies ist die **Umkehrung** des dort behobenen Problems:

- ADR-0015: **ein** reales Ereignis wird auf **mehrere** `external_id`s verteilt (ein POI je
  betroffener Haltestelle), die mangels Zusammenführungslogik dauerhaft getrennt bleiben.
- ADR-0024 (hier): **eine** `external_id` repräsentiert nacheinander **mehrere**, fachlich
  unabhängige reale Ereignisse, weil die ID-Wiederverwendung durch Wiener Linien nie erkannt
  wird.

Ein mögliche Spur zur ID-Struktur liefert ADR-0015 selbst (Abschnitt „Konsequenzen"): `name`
folgt dem Muster `R<Haltestellen-ID>-<Ereignis-Suffix>` (z. B. `R1748-399`, Suffix `-399` =
Ereignis). Ob und wie dieser Suffix von Wiener Linien wiederverwendet wird, ist nicht aus dem
Feed selbst ableitbar, ohne Wiener-Linien-internes Wissen zu erfinden — siehe „Keine erfundenen
Schnittstellen" im ursprünglichen Rebuild-Plan (heute: [PROJECT_GUIDE.md](../PROJECT_GUIDE.md)).

### Weitere live verifizierte Fälle (2026-09-18)

Weitere reale Slugs wurden gegen `https://api-next.öffi.at` geprüft; alle
bestätigen dasselbe Muster, teils deutlich ausgeprägter als der ursprüngliche Befund:

- `fahrleitungsgebrechen-umleitung-bis-2026-08`: 66 `updates[]`-Einträge, mindestens vier
  unzusammenhängende Ereignisse (Fahrleitungsgebrechen → Verkehrsunfall → Stromstörung/Falschparker
  im Wechsel → Veranstaltungsumleitung).
- `25-fahrtbehinderung-fremder-verkehrsunfall-2026-08`: 7.777 `updates[]`-Einträge, mindestens
  ~10 unzusammenhängende Ereignisse über 18 Tage, darunter zwei Veranstaltungsumleitungen zu
  Parlament/Volkstheater bzw. Schwarzenbergplatz, die geografisch nicht zum Donaustadt-Grundfall
  passen. Eine im Content genannte Linie (31) fehlt im strukturierten `impacts`-Array — Folge
  derselben ID-Wiederverwendung, kein separater Fehler.
- `71-verkehrsunfall-betrieb-ab-st-marx-2026-09`: mind. 4–5 unzusammenhängende Ereignisse über
  11 Tage.
- `falschparker-umleitung-ueber-die-linien-2026-09`: schwächerer/mehrdeutiger Grenzfall
  (Kategoriewechsel „Falschparker" → „Veranstaltung" nach 9 Tagen) — als Kalibrierungs-Testfall
  für die Heuristik übernommen.
- `3a-haltest-verlegt-nacht-kaerntner-ring-5-2026-09`: transiente Fremdinhalte, die kurzzeitig
  zwischengeschoben werden und danach zum Basisinhalt zurückkehren — dasselbe Muster in kleinerem
  Maßstab.

Geprüft und verworfen wurde die Hypothese, ein einzelner Feed-Eintrag könne gleichzeitig in
mehrere Disruptions geschrieben werden (ein potenziell schwererer, separater Bug): strukturell
nicht möglich, da `external_id` datenbankseitig eindeutig ist und jeder Import-Durchlauf pro
bekanntem Eintrag genau eine `disruptionId` aktualisiert. Wiener Linien verteilt denselben
Ereignisinhalt stattdessen routinemäßig unter vielen verschiedenen `name`-Werten — beobachtete
Fälle mit identischem Inhalt unter mehreren IDs sind unabhängige, gleichzeitige Instanzen
desselben hier beschriebenen Mechanismus, keine zusätzliche Fehlerklasse.

## Entscheidung

**Option A (Kontinuitätsprüfung) kombiniert mit einem neuen Retirement-Mechanismus in
`external_references`** — nicht die ursprünglich skizzierte `disruption_redirects`-Wiederverwendung,
da die alte Störung ein real abgeschlossenes Ereignis bleibt, das unter seinem eigenen Slug
weiterhin auflösbar sein muss (kein „dieser Slug meint jetzt etwas anderes"-Redirect).

Harte Invariante (Vorgabe): eine bereits abgeschlossene/retired `external_id` darf bei
späterem fachlich neuem Auftreten nicht mehr dieselbe Störung aktualisieren. Stattdessen: neue
Störung + neue Zuordnung; der historische Datensatz bleibt unverändert.

**Schema** (Migration `20260919120000_external_references_retirement.ts`): `external_references`
erhält eine `retired_at timestamptz NULL`-Spalte; die bisherige tabellenweite
`UNIQUE(entity_type, provider_id, external_id)` wird durch einen Partial-Unique-Index auf
`WHERE retired_at IS NULL` ersetzt. Dadurch existiert je Tripel zu jedem Zeitpunkt höchstens eine
_aktive_ Zuordnung, während alle historischen Zuordnungen unverändert erhalten bleiben (löst
Konsequenz-Anforderung „ohne die Historie zu verlieren").

**Kontinuitäts-Heuristik** (`src/modules/disruptions/domain/external-id-continuity.ts`,
`assessExternalIdContinuity`), angewendet beim Abgleich eines bekannten `external_id` gegen den
Zustand der Störung vor diesem Import-Tick:

- Hartes Faktum, unabhängig von der Kategorie: war die Störung bereits `deleted`, ist jede
  Wiederverwendung ihrer `external_id` per Definition ein Bruch — nie eine Fortsetzung. Dieselbe
  Regel setzte Legacy strukturell um (`WHERE wl_id = ? AND deleted = 0` in
  `scripts/import_disruptions.php`); die aktuelle, `external_references`-basierte Zuordnung hatte
  diesen Schutz verloren (reaktivierte eine `deleted`-Störung in-place) — dieser Zweig stellt ihn
  wieder her.
- Sonst: unveränderte Kategorie gilt immer als Fortsetzung.
- Kategoriewechsel **und** (`resume_time`/`end_time` bereits vergangen **oder**
  `disruptions.last_changed_at` ≥ 24 Stunden alt) gilt als Bruch, sonst als Fortsetzung.
  `last_changed_at` (nicht `external_references.last_seen_at`, das bei jedem Tick inkl.
  No-Op-Resync aktualisiert wird) misst, wie lange der Inhalt tatsächlich unverändert stand.

**Ablauf bei erkanntem Bruch** (`importDisruptionsBatch`s Known-Entries-Schleife,
`disruptions-repository.ts`): die alte `external_references`-Zeile wird zuerst retiriert
(`retired_at` gesetzt), danach eine neue Störung samt neuer `external_references`-Zeile für
denselben `external_id` angelegt (`insertSplitDisruption`) — durch die Retirierung fällt die alte
Zeile aus dem Partial-Index heraus, sodass keine Konfliktkollision entsteht. Die alte
`disruptionId` wird bewusst nicht als „in diesem Tick berührt" markiert: hat sie keine weitere
aktive Zuordnung mehr, greift der bereits bestehende, getestete Deletion-Guard/Terminierungspfad
automatisch und beendet sie sauber, ohne dass dieser Code ihren Titel/ihre Beschreibung/Historie
je anfasst.

Nachtrag 2026-09-27: Solche retirierten Störungen zählen jetzt auf **beiden** Seiten der
Guard-Quote nicht mehr mit. Sie sind nicht verdächtig, und sie bleiben auch nicht im Nenner. Das
galt bisher nur für den Zähler, obwohl der Code-Kommentar beides behauptete. Details und die
zusätzliche Gruppe „regulär abgelaufen" in ADR-0022, Nachtrag (2026-09-27).

Option B (stabileres Identitätsfeld) bleibt verworfen — unverändert keine verifizierte Alternative
zu `name` im Feed. Option C (reines Cool-down-Fenster) ist im Kern in der Heuristik enthalten
(zeitbasierter Anteil), aber allein — wie in der ursprünglichen Analyse festgestellt — nicht
ausreichend für den live beobachteten Fall ohne erkennbare Beendigung dazwischen; die Kombination
mit dem Kategoriewechsel-Signal und dem harten `deleted`-Faktum deckt auch diesen Fall ab.

## Konsequenzen

Ab sofort erzeugt ein erkannter Bruch eine neue Störung mit eigenem Slug statt die bestehende zu
überschreiben; die alte Störung bleibt unter ihrem Slug unverändert auflösbar (siehe Testfall
„keeps a retired mapping intact ... independently resolvable at its own slug",
`tests/integration/wiener-linien-import.integration.test.ts`). **Keine rückwirkende Bereinigung**
bereits betroffener Produktionsdatensätze (z. B. das live beobachtete Beispiel
`43-gleisbauarbeiten-...`) — das bleibt außerhalb dieses Auftrags, analog zu ADR-0029 als
möglicher separater Folgeauftrag.

Der Schwellenwert (24 Stunden) und das Kategoriewechsel-Signal sind Heuristiken mit
Fehlklassifikationsrisiko, wie oben beschrieben. Nach Rollout sollten `created`/`changed`-Zähler
aus `importDisruptionsBatch` beobachtet werden; bei Bedarf ist die Schwelle oder ein
zusätzliches Signal (Titel-/Beschreibungs-Unähnlichkeit) nachzujustieren.

Zur Abschätzung des vor dieser Entscheidung bereits aufgelaufenen Umfangs — schreibgeschützt,
nicht Teil dieser Aufgabe ausgeführt, zur Ausführung gegen eine Kopie der Datenbank vorbereitet:

```sql
-- Grobschätzung: Störungen, deren updates[]-Verlauf (aus disruption_versions)
-- mehr als einen erkennbar unterschiedlichen Titel-/Beschreibungsblock
-- enthält, getrennt durch eine Lücke von mehr als einer typischen
-- Feed-Update-Pause. disruption_versions führt keine eigene category_id
-- (siehe Migration 20260816130000) — ein Kategoriewechsel ist über diese
-- Tabelle nicht rekonstruierbar und daher bewusst nicht Teil des
-- Kriteriums. Kann falsch positive Treffer für echte, mehrfach
-- umformulierte Updates eines einzigen Ereignisses enthalten —
-- Handnachprüfung nötig, keine automatische Grundlage für eine
-- Bereinigung.
WITH v AS (
  SELECT disruption_id, version_no, title, description, valid_from,
         LAG(title) OVER w AS prev_title,
         LAG(description) OVER w AS prev_description,
         LAG(valid_from) OVER w AS prev_valid_from
  FROM disruption_versions
  WINDOW w AS (PARTITION BY disruption_id ORDER BY version_no)
)
SELECT disruption_id, COUNT(*) AS erkannte_ereignis_wechsel
FROM v
WHERE prev_title IS NOT NULL
  AND (title IS DISTINCT FROM prev_title OR description IS DISTINCT FROM prev_description)
  AND valid_from - prev_valid_from > INTERVAL '1 day'
GROUP BY disruption_id
ORDER BY erkannte_ereignis_wechsel DESC;
```

## Alternativen

**Nichtstun (vormaliger Zustand, bis 2026-09-18).** Kein Implementierungsaufwand, kein Risiko
einer falschen automatischen Aufteilung. Kosten: eine einmal geteilte/indexierte Störungs-URL
kann im Lauf der Zeit ein anderes, fachlich unabhängiges Ereignis beschreiben, ohne dass
Nutzer:innen das an der URL erkennen können — live bestätigt an mehreren realen Fällen (siehe
Kontext). Verworfen zugunsten der oben beschriebenen Entscheidung.

**`disruption_redirects`-Wiederverwendung (ADR-0007/ADR-0015-Mechanismus).** Verworfen: dieser
Mechanismus bedeutet „dieser Slug meint jetzt kanonisch etwas anderes" (Merge/Weiterleitung). Der
hier vorliegende Fall ist keine Zusammenführung — die alte Störung bleibt ein eigenständiges,
abgeschlossenes reales Ereignis, das unter seinem eigenen Slug auflösbar bleiben muss, nicht auf
die neue Störung weiterleiten soll.

**Reines Cool-down-Fenster ohne Kategoriewechsel-Signal (Option C isoliert).** Verworfen als
alleinige Lösung: löst nicht den live beobachteten Fall ohne erkennbare Beendigung zwischen zwei
Ereignissen (siehe Kontext). Der zeitbasierte Anteil ist stattdessen als Teilsignal in die
implementierte Heuristik eingeflossen.

**Stabileres Identitätsfeld (Option B).** Weiterhin verworfen, mangels verifiziertem Kandidatenfeld
im Feed — keine erfundenen Schnittstellen.

## Nachtrag (2026-09-27): Zeitkriterium aus dem eigenen Member-State

Siehe [ADR-0035](./0035-disruption-lifecycle-member-state.md) §5. Das Zeitkriterium des Kontinuitätschecks („bei Kategoriewechsel: altes Ereignis zeitlich schon vorbei") liest nicht mehr die aggregierten `end_time`/`resume_time` der Störung. Es liest das eigene effektive Ende der konkret wiederverwendeten External-ID aus `disruption_member_state` (`resume_time ?? end_time`, Aufzug nie). Fehlt der Member-State (Altbestand) oder hat er kein zuverlässiges Ende, greift das Zeitkriterium nicht. Es gibt keinen Rückfall auf die Gruppenzeiten. Die harte `deleted`-Regel und das unabhängige `staleGap`-Kriterium bleiben unverändert.

`retired_at` bleibt ausschließlich die Markierung eines Identitätsbruchs. „Fehlt im aktuellen Snapshot" ist ein eigener Zustand (`disruption_member_state.is_present`/`missing_since_at`). Der Member-State hängt per FK an der Referenzzeile: eine retirierte Referenz behält ihren eingefrorenen Stand, und der öffentliche Read-Pfad berücksichtigt ihn für das historische Ereignis weiter (`last_seen_at`, `effective_end_time`).

## Nachtrag (2026-09-27): Kategorie-Regel entfällt — siehe ADR-0037

Die Regel „unveränderte Kategorie gilt immer als Fortsetzung" ist widerlegt und entfällt.

Live-Fall Linie 18: `R<rbl>-<LineID>` ist ein Slot pro Haltestelle und Linie, und WL führt fast jede akute Meldung in Kategorie 3. So wurde ein Slot, der von Rettungseinsatz über Polizeieinsatz zu Veranstaltung wechselte, zu einer Störung zusammengeführt. Auch das Zeitkriterium entfällt: „Inhalt ≥ 24 h unverändert" bzw. „eigenes Ende vorbei".

Es gilt jetzt [ADR-0037](./0037-slot-ids-event-identity.md):

1. `deleted`
2. bestätigte Abwesenheit (ADR-0035-Presence `absent`)
3. unveränderter Inhalt
4. Ursachenwechsel im Titel oder disjunkte Linien
5. sonst Fortsetzung

Der Retire-und-neue-Störung-Pfad dieser ADR bleibt unverändert.

## Nachtrag (2026-11-19): Wortgleiche Folgemeldungen werden fortgesetzt

### Kontext

Die Wiener Linien stellen Haltestellenhinweise zu Baustellen jeden Tag wortgleich neu aus. Der Slot (`R<rbl>-<LineID>`, ADR-0037) trägt den Hinweis bis zum angekündigten Ende (meist 23:59), verschwindet aus dem Feed und kommt am nächsten Morgen (meist 04:45) mit neuem Gültigkeitsfenster zurück. Regel 1 („`deleted` → diverged") hat daraus jeden Tag eine neue Störung mit neuem Slug gemacht. Belege vom 19.11.2026: 26E Donaufelder Straße hatte seit 14.09. elf Versionen, 5B Pappenheimgasse läuft täglich 04:45–23:59 (Lücke 4 h 46 min), und alle 16 aktiven Haltestellenhinweise wurden am 19.11. um 00:00 neu angelegt. Folge waren aufgeblähte „Zugehörige Meldungen" (ADR-0040) und eine verzerrte Statistik (ADR-0043).

### Entscheidung

Vor Regel 1 und 2 steht eine enge Ausnahme (`domain/word-identical-resumption.ts`, Ergebnis `resumed`): Ein `deleted` oder `absent` Member setzt seine Störung fort, wenn alles gilt:

- kein Aufzug (deren Zeiten sind Reparaturtermine, ADR-0035) und keine News;
- Titel, Beschreibung und Linienmenge des Members sind wortgleich, und der alte Inhalt ist bekannt;
- gleicher Grouping-Key (Provider, Art, Kategorie, normalisierter Text);
- der Member hatte ein bekanntes effektives Ende (resume ?? end) und hat den Feed frühestens 15 Minuten davor verlassen, also regulär und nicht vorzeitig zurückgezogen;
- er taucht spätestens um das erste 08:00 Wiener Zeit nach diesem Ende wieder auf.

Eine feste Stundenschwelle (zuerst 6 h) passt nicht: Lücken über Nacht bis knapp 5 h sind belegt, und Tageslinien fahren ab etwa 04:30–05:00. Das 08:00-Fenster lässt Spielraum, ohne einen Hinweis vom Nachmittag mit einem neuen vom Folgetag zu verbinden. Nachtlinien (N…) sind bewusst nicht gesondert behandelt; der Dry-Run der Wartungs-CLI weist sie aus.

Die Fortsetzung läuft durch den bestehenden Pfad: `status` ist Teil des Content-Hashs, also schreibt `upsertDisruptionContent` eine neue Version mit `active` und setzt `deleted_at` zurück. Die Historie zeigt „aktiv, beendet, aktiv, …" unter einem Slug.

### Altbestand

`pnpm db:merge-word-identical-follow-ups` (Dry-Run als Standard, `--force` schreibt) legt bestehende Ketten in die älteste Störung (`domain/follow-up-chains.ts`, `follow-up-merge-repository.ts`). Zwei Störungen bilden eine Kette, wenn die spätere aus einer `external_id` der früheren entstanden ist und dieselbe Regel wie oben zutrifft, beurteilt auf den gespeicherten Zeilen. Wie bei ADR-0015 werden Referenzen umgehängt, Slugs per 301 umgeleitet und Bestätigungen addiert. Anders als dort bleibt die Historie: Die Versionen der Folgemeldungen werden angehängt und neu nummeriert. Die älteste Störung übernimmt den Lebenszyklus der neuesten (Status, Zeiten, Hash, provider_meta, Grouping-Key) und behält ihren Text und ihr `description_html`.

### Offen

- Ob WL Haltestellenhinweise jemals mit **neuer** `external_id` neu ausstellt. Die Belege zeigen wiederverwendete Slots; neue Ids würden weiterhin als neue Störung angelegt.
- Nachtlinien: nach dem ersten Dry-Run entscheiden.

## Nachtrag 2026-11-25: neue Störungen über alle alten hinweg bündeln

Am 2026-11-25 ab 04:00 setzte WL den Aktionstext „Kein Platz für Gewalt“ auf rund 76 Haltestellenanzeiger. Jeder dieser Slots hatte vorher einen anderen, bereits beendeten Hinweis getragen und war damit nach Regel 1 `diverged`. Die neuen Störungen wurden bisher **je alter Störung** gebündelt, also entstand je Slot eine eigene Zeile. Die Duplikat-Zusammenführung (ADR-0015) hätte danach 73 von 110 aktiven Zeilen zusammenlegen müssen; ihr Deletion Guard hat das zu Recht abgelehnt („Zusammenfuehrung uebersprungen …“), und die Zeilen blieben getrennt.

Neu: Die alten Referenzen werden wie bisher pro alter Störung retired. Die neuen Störungen entstehen aber erst nach der Schleife, gebündelt über **alle** abweichenden Einträge des Ticks mit derselben Regel wie `planGrouping`/`planConsolidation` (Grouping-Key und verkettete Startzeiten innerhalb 1800 s). Ein abweichender Eintrag wird weiterhin nie an eine bestehende Störung angehängt, damit er nicht in die Zeile zurückfällt, die er gerade verlassen hat. Quellen ohne Gruppierung (News, Aufzüge) bündeln wie bisher nur je alter Störung.

Nicht gelöst und offen: Trägt ein Slot noch einen **aktiven** Hinweis ohne erkennbare Ursache, gilt ein neuer Aktionstext ohne Ursache nach Regel 5 als Fortsetzung und überschreibt ihn. Ob das am 2026-11-25 vorkam, ist nicht geprüft.

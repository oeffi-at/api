# ADR-0029: Einmaliges Backfill-CLI für bereits diverged Störungsgruppen, plus Fix des "last writer wins"-Fallbacks

- **Status**: Accepted
- **Datum**: 2026-09-17

## Kontext

Nach der Umsetzung von ADR-0028 (`external_references.grouping_key`) zeigte sich, dass die
konkret in ADR-0028 beschriebene Referenzstörung
(`25-fahrtbehinderung-fremder-verkehrsunfall-2026-08`) weiterhin den alten,
kaputten Zustand zeigte — sowie einen zweiten, unabhängigen Fall mit
demselben Symptom (`74a-bauarbeiten-busse-halten-victor-braun-2026-09`), was
belegt, dass es sich nicht um einen Einzelfall handelt.

Zwei getrennte Ursachen erklären, warum ADR-0028s Selbstheilung hier nicht
gegriffen hat:

1. **ADR-0028 ist bewusst nicht rückwirkend** (Punkt 4 dort): Sie repariert
   eine Gruppe nur, wenn eines ihrer Mitglieder in einem künftigen Tick mit
   frischem Inhalt erneut im Feed auftaucht. Ein Mitglied, das den Feed
   bereits verlassen hat, bevor es je wieder importiert wurde, bleibt
   dauerhaft an seiner alten Gruppe hängen — eine bewusste, dokumentierte
   Grenze. Zusätzlich wird nirgends Inhalt (Titel/Text) pro Mitglied
   persistiert — nur der zuletzt schreibende Wert auf `disruptions.title`/
   `description` überlebt. Eine reine Datenbank-Abfrage kann Divergenz
   also höchstens _erkennen_, aber ohne frischen Feed-Inhalt oder eine
   manuelle Eingabe keine neue, inhaltlich korrekte Störungszeile anlegen.

2. **Ein eigenständiger, zusätzlicher Fehler** im Live-Pfad selbst
   (`disruptions-repository.ts`, dem Kill-Group-Check aus ADR-0028): Für
   ein Mitglied ohne eigenen persistierten `grouping_key` (jede Zeile, die
   seit der Migration `20260917110000` noch nie neu importiert wurde) fiel
   der Code auf die **geteilte, "last writer wins"-Spalte
   `disruptions.grouping_key`** zurück. Da das aktiv weiterlaufende
   Bauprojekt-Mitglied (`I20260909-0007`) bei jedem Tick neu importiert
   wird, ist es der "zuletzt schreibende" — die kalten `R<rbl>-125`-
   Einträge erhielten dadurch künstlich denselben Schlüssel zugewiesen,
   und ihre tatsächliche Divergenz wurde **maskiert**, obwohl das aktive
   Mitglied bei jedem einzelnen Tick frischen Inhalt liefert. Das ist die
   eigentliche Erklärung, warum sich der gemeldete Fall trotz laufendem
   Cronjob nicht von selbst heilte — unabhängig von Punkt 1 oben.

## Entscheidung

1. **Fix des Fallback-Fehlers** (Punkt 2 oben): Ein Mitglied ohne eigenen
   persistierten `grouping_key` wird nicht länger durch den Wert der
   geteilten `disruptions.grouping_key`-Spalte ersetzt, sondern aus dem an
   `planGroupSplit` übergebenen Vergleich vollständig ausgeschlossen. Die
   gemeinsame Filter-/Auswahl-Logik lebt jetzt als
   `resolveGroupSplitDecisions` in `domain/group-split.ts`, damit der
   Live-Pfad (`importDisruptionsBatch`) und das neue Backfill-CLI (siehe
   unten) exakt dieselbe Regel anwenden und nie widersprüchlich
   entscheiden können.

2. **Aufhebung von ADR-0028 Punkt 4** ("bewusst kein Backfill-CLI") unter
   ausdrücklicher Entscheidung für die konkret gemeldeten Fälle:
   Ein neues, einmaliges Wartungs-CLI `pnpm db:split-diverged-disruptions`
   (`src/platform/database/cli/split-diverged-disruptions.ts`), nach dem
   Muster der bestehenden Einmal-CLIs (`merge-duplicate-disruptions.ts`,
   `backfill-news-media.ts`: dry-run per Default, `--force` zum
   Anwenden, alles läuft in derselben Transaktion, die bei fehlendem
   `--force` zurückgerollt wird).

   - `findDivergedGroups` (`disruptions-repository.ts`) scannt — anders als
     der Live-Pfad — **alle** Störungen mit mehr als einem
     `external_references`-Eintrag im gewählten Scope, nicht nur die, deren
     Mitglied gerade in diesem Tick zufällig erneut auftaucht. Da Inhalt
     pro Mitglied grundsätzlich nicht persistiert ist (siehe Kontext,
     Punkt 1), kann dieser Scan Divergenz nur anhand bereits bekannter
     (nicht-`null`) `grouping_key`-Werte _erkennen_ — mit vier möglichen
     Ergebnissen je Gruppe: `ok`, `diverged-detected`, `unresolved-members`
     (mindestens ein Mitglied hat keinen bekannten Schlüssel, aber die
     bekannten stimmen überein) oder `insufficient-data` (kein Mitglied hat
     einen bekannten Schlüssel).
   - Da selbst ein bekannter `grouping_key` keinen Inhalt liefert, kann das
     CLI einen erkannten Split nur materialisieren, wenn es Inhalt aus
     einer von zwei Quellen bekommt: `--refetch` (live erneuter Abruf
     beider WL-Feeds, Wiederverwendung von `WienerLinienDisruptionProvider`/
     `validateDisruptionsFeed`/`mapDisruptionsFeed`/`normalizeEntry` — exakt
     dieselbe Pipeline wie ein regulärer Import, nur ohne Media-Mirroring)
     oder `--force-split <externalIds> --title … --description … --category-id
<id>` (explizit vom Menschen vorgegebener Inhalt für ein Mitglied, das
     im Feed endgültig nicht mehr auftaucht). Die per `--force-split`
     genannten IDs werden **immer** ausgegliedert, unabhängig davon, welche
     Seite `resolveGroupSplitDecisions`s "ältestes Mitglied gewinnt"-Heuristik
     als Survivor wählt — eine explizite menschliche Entscheidung darf nicht
     durch die automatische Heuristik verworfen werden. `--category-id` ist
     verpflichtend und muss eine positive Ganzzahl sein, weil die
     `category_id` der alten Störungszeile potenziell bereits durch den
     "last writer wins"-Effekt verschmutzt ist. Außerdem müssen alle explizit
     genannten IDs Mitglieder der mit `--only` ausgewählten, tatsächlich
     reparierbaren Gruppe sein. Ohne mindestens eine der beiden Inhaltsquellen (Refetch
     oder `--force-split`) ist `--force` für die betroffene Gruppe ein No-Op
     — es gibt schlicht nichts, woraus eine neue Zeile mit echtem Inhalt
     entstehen könnte.
   - Das eigentliche Anlegen der neuen, ausgegliederten Störung passiert
     über `insertSplitDisruption` — dieselbe Funktion, aus der
     `importDisruptionsBatch`s Live-Pfad seinen bisherigen Inline-Code
     extrahiert bekommen hat. Es gibt damit **eine** Stelle, die eine
     Split-Störung erzeugt, nicht zwei driftgefährdete Kopien.
   - Der gesamte Ablauf (Scan, optionaler Live-Refetch, Anwenden) läuft
     innerhalb derselben Advisory-Locks wie die regulären Importjobs. Beide
     Locks werden auf derselben, für den gesamten Ablauf gepinnten physischen
     Datenbankverbindung erworben, verwendet und wieder freigegeben
     (`WL_TRAFFIC_LOCK_KEY`/`WL_NEWS_LOCK_KEY`, `platform/database/
advisory-lock.ts`) — nicht nur um die abschließende Schreibtransaktion
     herum. Ohne das könnte ein paralleler Cronjob-Tick genau die Mitglieder,
     die dieser Lauf gerade verplant, neu zuordnen oder selbst splitten,
     während dieser (potenziell langsame, HTTP-abhängige) Lauf noch mit
     seinem eigenen, dann bereits veralteten Plan rechnet.

## Konsequenzen

- Der Fallback-Fix (Punkt 1 der Entscheidung) ändert das Verhalten des
  Live-Pfads: ein Mitglied ohne bekannten `grouping_key` wird nie mehr
  fälschlich als übereinstimmend mit dem aktivsten Mitglied gewertet,
  sondern bleibt — wie von ADR-0028 eigentlich beabsichtigt — unangetastet,
  bis sein eigener Schlüssel bekannt wird.
- Für ein Mitglied, das den Feed bereits endgültig verlassen hat, bleibt
  `--force-split` die einzige Möglichkeit, es aus einer falschen Gruppe zu
  lösen — das ist eine bewusste, pro Fall von einem Menschen zu treffende
  Entscheidung, kein automatischer Rateschritt. Inhalt für ein solches
  Mitglied ist aus der Datenbank grundsätzlich nicht rekonstruierbar.
- Kein rückwirkendes Umschreiben bereits bestehender Versionshistorien —
  dieselbe Grenze wie in ADR-0028: `insertSplitDisruption` legt ausschließlich
  eine neue Zeile an und verändert die alte nicht.
- `import_run_id` der so erzeugten `disruption_versions`-Zeilen ist `null`
  (die Spalte ist bereits nullable) — dieses CLI ist bewusst kein
  automatisierter, getrackter Importlauf wie die regulären Cronjobs.
- Eine PR mit neuer Migration weist im PR-Text auf den nötigen
  `migrate`-Lauf hin (`.github/pull_request_template.md`).

## Alternativen

- **Automatischer Live-Refetch ohne `--force-split`-Option**: verworfen —
  ein Mitglied, das den Feed endgültig verlassen hat, braucht zwingend
  menschlich geprüften Inhalt; ein CLI, das in diesem Fall einfach nichts
  tut, würde den gemeldeten Fall nicht lösbar machen.
- **Rückwirkendes Umschreiben der alten Versionshistorie beim Split**:
  verworfen — widerspricht ADR-0028s expliziter Konsequenz und würde eine
  bereits öffentlich sichtbare, historisch korrekte Historie nachträglich
  verändern.
- **Automatischer `pending migrations`-Check beim Prozessstart** als
  Absicherung gegen den ursprünglichen Cronjob-Fehler: nicht Teil dieser
  ADR — das wäre eine ungeplante Erweiterung über den gemeldeten Fehler
  hinaus; die PR-Checkliste (siehe Konsequenzen) deckt den eigentlichen
  Prozessschritt bereits ab.

## Nachtrag (2026-09-27): Status `legacy-keys` — siehe ADR-0037

`findDivergedGroups` meldet Mitglieder mit Legacy-Key als eigenen Status `legacy-keys` (Feld `legacyKeyExternalIds`). Sie werden nicht in `unresolved-members` oder `insufficient-data` eingeordnet. Die Umstellung übernimmt `db:backfill-grouping-key-v2`.

Issue #27 (Bind-Parameter-Überlauf) ist behoben; Regressionstests dazu stehen in `tests/integration/contamination-repair.integration.test.ts`.

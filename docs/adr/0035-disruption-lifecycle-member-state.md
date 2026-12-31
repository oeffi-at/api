# ADR-0035: Störungs-Lifecycle — Member-State, effektives Ende, Freshness

- **Status**: Accepted
- **Datum**: 2026-09-27
- **Bezug**: [ADR-0016](./0016-planned-vs-acute.md), [ADR-0022 Nachtrag 2026-09-27](./0022-betriebs-benachrichtigungen.md), [ADR-0024](./0024-external-id-reuse-and-disruption-identity.md), [ADR-0028](./0028-group-split.md)

## Kontext

Eine gruppierte Störung fasst mehrere Feed-Einträge (External-IDs, je eine `external_references`-Zeile) zusammen. `aggregateGroupTimes()` bildet daraus die öffentlichen Zeiten: frühester Start, späteste `end_time`, späteste `resume_time`. Die Rohzeiten der einzelnen Einträge gingen danach verloren.

Daraus entstanden drei Fehler:

1. **Gruppenende aus dem Maximum.** Der Deletion Guard (ADR-0022, Nachtrag) wertete „erwartbar abgelaufen" auf den aggregierten Zeiten. Aus `23:00 + unbekannt` wurde `23:00`. Ein Mitglied ohne bekanntes Ende konnte die Gruppe also als abgelaufen erscheinen lassen. Dasselbe galt für den ADR-0024-Kontinuitätscheck.
2. **Drei Begriffe vermischt.** `last_changed_at` (Inhalt/Daten geändert), „noch im Feed" und „beendet" wurden im Frontend gleichgesetzt. `staleDisruption.ts` hielt eine seit sieben Tagen inhaltlich unveränderte, aber alle fünf Minuten weiter gemeldete Störung für veraltet.
3. **Vier Antworten auf eine Frage.** Status-Chip, „Bis"-Anzeige, Abfahrtsmonitor und Veraltet-Hinweis rechneten jeweils selbst `end_time ?? resume_time`, teils auch für Aufzüge.

## Entscheidung

### Begriffe

| Feld / Zustand       | Bedeutung                                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `last_changed_at`    | Inhalt oder Daten der Störung haben sich geändert (versionierte Felder inkl. Zeiten). Kein Freshness-Signal.                                      |
| `last_seen_at`       | Der Provider hat das Ereignis zuletzt positiv im Feed gemeldet. Bewegt sich mit jedem Importtick, der es noch meldet.                             |
| `effective_end_time` | Aus allen aktuellen Mitgliedern konservativ ableitbare Ablaufzeit; `null` = unbekannt.                                                            |
| `deleted`            | Persistierter Lifecycle: der Import hat die Störung beendet.                                                                                      |
| UI-„Beendet"         | Kann zwischen zwei Importticks schon aus `effective_end_time` und `last_seen_at` abgeleitet sein, bevor der nächste Import `deleted` persistiert. |

`end_time` und `resume_time` bleiben unverändert im Vertrag. Sie sind Anzeige- und Aggregatdaten und kein Ersatz für den Member-State.

### 1. Member-State als 1:1-Erweiterung

Neue Tabelle `disruption_member_state` (Migration `20260927130000`), Primärschlüssel und FK auf `external_references.id` mit `ON DELETE CASCADE`:

- `start_time`, `end_time`, `resume_time`: die **unaggregierten** Zeiten dieses Feed-Eintrags;
- `is_present`: gehört das Mitglied noch zum aktuellen Ereignis;
- `missing_since_at`: erster akzeptierter Snapshot, in dem es fehlte (pending);
- `last_seen_import_run_id`, `updated_at`.

Bewusst keine disruption-spezifischen Spalten an der generischen `external_references`. Weil der Zustand an der Referenz hängt, wandert er bei Merge (Konsolidierung), Split (ADR-0028) und Retirement (ADR-0024) ohne eigenen Code mit.

`external_references.last_seen_at` bleibt die kanonische positive Beobachtungszeit. `upsertExternalReference()` bekommt den festen `importObservedAt` des Batches: ein Tick hat für alle gesehenen Mitglieder denselben Zeitpunkt. Die Rohzeiten werden direkt danach geschrieben, aus `entry.normalized`, bevor `withAggregatedTimes()` sie für die öffentliche Zeile zusammenführt.

### 2. Eine kanonische Ablaufregel

`modules/disruptions/domain/member-lifecycle.ts`:

- **`effectiveMemberEnd`**: `resume_time ?? end_time`; Aufzug → `null`.
  `resume_time` hat bewusst Vorrang, auch wenn beide gesetzt sind und `resume_time` früher liegt (Ende 23:00, Wiederaufnahme 22:00 → 22:00). Die Wiederaufnahme ist die Prognose des Providers für das Ereignis selbst und damit die spezifischere, aktuellere Aussage. `end_time` ist das Gültigkeits- oder Planfenster der Meldung und gilt nur ohne Wiederaufnahme-Prognose. Ein zu frühes Ende fängt die Freshness ab: ein noch gemeldetes Mitglied fehlt nie (Import), und eine nach ihrem Ende noch gesehene Störung ist wieder aktiv (UI).
  Nachtrag 2026-11-19: Eine `resume_time`, die nicht nach der eigenen `start_time` des Mitglieds liegt, ist keine Prognose und wird ignoriert (dann entscheidet `end_time`, sonst bleibt das Ende unbekannt). Wiener Linien liefert bei manchen laufenden Störungen Wiederaufnahme = Beginn (real: „D, 1, 2, 71: Aktuelle Wetterlage“, 19:23–19:23). `plausibleResumeTime()` in `member-lifecycle.ts`, SQL-Zwilling in `lifecycle-sql.ts`.
- **`effectiveGroupEnd`**: über die aktuellen Mitglieder (`is_present`, pending eingeschlossen). Aufzug → `null`; ein Mitglied ohne State oder ohne effektives Ende → `null`; sonst das Maximum. `23:00 + unbekannt` ist unbekannt.
  Hat eine Gruppe kein präsentes Mitglied mehr, weil sie durch Verschwinden endete, entscheidet ihre letzte Zusammensetzung: die Mitglieder mit dem jüngsten `missing_since_at`. So behält ein archiviertes Ereignis sein Ende.

Aufzüge sind von jeder zeitbasierten Ablaufableitung ausgeschlossen. Ihre Zeiten sind ein Reparatur- oder Wartungsfenster.

`aggregateGroupTimes()` aggregiert weiter für Anzeige und Versionsbildung. Sein Maximum ist kein Lifecycle-Beweis mehr.

### 3. Positive und negative Information im Import

`planMemberPresence()` legt fest, wie ein Tick die Mitgliedschaft ändert:

- **gesehen** → Zeiten, `last_seen_at`, `is_present = true`, `missing_since_at = null`. Das gilt auch bei einem Guard-Block, denn es ist positive Information.
- **nicht gesehen, Guard blockiert** → unverändert. Kein Start, kein Fortschreiben, kein Zurücksetzen.
- **nicht gesehen, Guard akzeptiert, erstes Mal** → pending: `missing_since_at = importObservedAt`, `is_present` bleibt `true`.
- **nicht gesehen, Guard akzeptiert, schon pending aus einem früheren akzeptierten Tick** → `is_present = false`.

Negatives Mitgliedswissen braucht damit zwei aufeinanderfolgende vertrauenswürdige Snapshots. Ein einzelner verkürzter oder flappender Tick kann kein Mitglied aus der Lifecycle-Berechnung werfen. Das gilt auch dann, wenn die Gruppe über andere Mitglieder weiter im Feed steht und der Guard deshalb gar nicht anspricht.

`retired_at` (ADR-0024) wird dafür nicht verwendet. Es bedeutet weiterhin Identitätsbruch, nicht „fehlt in diesem Snapshot".

### 4. Reihenfolge der Termination-Phase

Innerhalb der Import-Transaktion:

1. Positive Writes (gesehene Mitglieder) laufen in den Entry-Schleifen.
2. **Guard-Bewertung ausschließlich auf dem Pre-Tick-State.** Die Mitglieder nicht berührter Störungen wurden in diesem Tick nicht geschrieben. Missing-State dieses Ticks gibt es noch nicht, er kann den eigenen Guard-Accept also nie begründen. `planMissingTermination` teilt wie bisher in ADR-0024-ersetzt, erwartbar abgelaufen und guard-geschützt. „Erwartbar abgelaufen" heißt jetzt: kein Aufzug, jedes aktuelle Mitglied hat einen Member-State mit effektivem Ende, und jedes Ende liegt `<= importObservedAt`. Fehlt ein Wert → Guard. Der Nenner `guardEligibleBaseline` und die Env-Thresholds bleiben unverändert.
3. ADR-0024-ersetzte und erwartbar abgelaufene Störungen werden unabhängig vom Guard beendet.
4. **Guard-Block:** keine negative Presence-Änderung, sonst endet nichts.
5. **Guard-Accept:** `planMemberPresence` läuft für alle aktiven Störungen des Scopes, auch für vollständig verschwundene. Diese durchlaufen damit present → pending → absent.
6. **Post-Tick-Termination:** Eine guard-geschützte fehlende Störung endet erst, wenn danach kein Mitglied mehr `is_present` ist (pending zählt als präsent). Eine Störung ohne jede nicht-retirierte Referenz endet sofort.

**Folge:** Eine Störung ohne bekanntes Ende, die vollständig verschwindet, wird erst im zweiten aufeinanderfolgenden akzeptierten Tick `deleted`, bei fünfminütigem Cron also etwa fünf Minuten später als bisher. Bis dahin zeigt die UI sie weiter als aktiv, weil kein Ende bekannt ist. Das ist bewusst dieselbe Flap-Toleranz wie bei einzelnen Mitgliedern. Störungen mit bekanntem, vergangenem Ende betrifft das nicht: sie sind erwartbar abgelaufen und enden sofort.

### 5. ADR-0024-Kontinuität

Das Zeitkriterium des Kontinuitätschecks nutzt nur noch den Member-State der konkret wiederverwendeten External-ID (`memberEnd`):

- `Date`: eigenes effektives Ende;
- `null`: State vorhanden, aber kein zuverlässiges Ende (auch jeder Aufzug);
- `undefined`: Altbestand ohne State.

Nur ein vergangenes `Date` erfüllt das Zeitkriterium. Es gibt keinen Rückfall auf aggregierte Gruppen- oder Disruption-Zeiten. `status = 'deleted'` → diverged und das unabhängige `staleGap`-Kriterium bleiben unverändert.

### 6. Öffentlicher Vertrag

Additiv in Liste, Detail und Monitor-Endpunkt: `last_seen_at` und `effective_end_time`, beide nullable. Berechnet zur Lesezeit in einer SQL-Definition (`modules/disruptions/lifecycle-sql.ts`, `LEFT JOIN LATERAL`):

- `last_seen_at` = jüngste Sichtung über alle Referenzen der Störung, **retired eingeschlossen**. Eine retired Referenz trägt die letzte Sichtung des alten Ereignisses. Der Wert stammt aus `external_references` und ist deshalb auch ohne Member-State vorhanden.
- `effective_end_time` = SQL-Zwilling von `effectiveGroupEnd`. Hat die Störung keine nicht-retirierte Referenz mehr (vollständig retiriertes altes Ereignis), entscheiden deren retired Referenzen mit ihrem eingefrorenen State. Ein Integrationstest prüft die Parität zwischen TypeScript und SQL.

`retired_at IS NULL` filtert damit nur die aktiven Guard- und Continuity-Entscheidungen im Import, nicht den historischen Read-Pfad.

**Lifecycle-Filter** `GET /v1/disruptions?lifecycle=current|ended`, serverseitig vor Count und Pagination. `ended` ist exakt die `displayStatus`-Regel des Frontends:

- `status = 'deleted'`, oder
- kein Aufzug, Start nicht in der Zukunft, `effective_end_time` vergangen und keine spätere Sichtung, oder
- eine akute Störung (`kind = 'disruption'`, weder `is_stop_change` noch `is_news`, bereits begonnen), deren `last_seen_at` älter als sieben Tage ist.

`current` ist das Komplement. Ohne Parameter bleibt alles unverändert. Damit filtert das Archiv „Beendet" korrekt, auch für noch DB-aktive Zeilen, ohne clientseitigen Nachfilter einer paginierten Seite.

**Nachtrag: alle drei Anzeigezustände.** `current` konnte „Aktiv" und „Geplant" nicht trennen. Deshalb akzeptiert `lifecycle` zusätzlich eine ODER-Liste aus `active`, `planned` und `ended` (z. B. `active,planned` oder `planned,ended`). `current` bleibt als Alias für `active,planned` bestehen.

- `planned`: nicht `deleted`, kein Aufzug, `start_time` in der Zukunft. Das entspricht dem dritten Schritt von `displayStatus` und ist disjunkt zu `ended`.
- `active`: weder `ended` noch `planned`.

Alle drei Zustände zusammen sind gleichbedeutend mit „kein Filter". Unbekannte Werte führen zu 400. Die Liste wird sortiert und dedupliziert, damit der Cache-Key nicht von der Reihenfolge abhängt.

`to` (`start_time < to`) bleibt ein eigener Zeitraumfilter. Zusammen mit `planned` schließt er genau die künftigen Starts aus.

**Cache:** Der Filter wird gegen die Anfragezeit ausgewertet. Eine gecachte Antwort (Namensraum `disruptions`, TTL `disruptionsSeconds`, derzeit 30 s) kann einen zeitbasierten Übergang um höchstens die Cache-TTL verspätet zeigen. Das ist die maximal akzeptierte Staleness. `lifecycle` ist Teil des Cache-Keys.

**Nachtrag 2026-11-15: Abfrageform des Filters.** Die Regel ist unverändert. Geändert hat sich nur, wie `GET /v1/disruptions` sie auswertet (`lifecycleFilterPredicate` in `lifecycle-sql.ts`). Bisher lief der Filter über den äußeren `LEFT JOIN LATERAL`; PostgreSQL rechnete die Lifecycle-Unterabfrage damit für jede Zeile der Historie, bei `status=all` also rund 450.000-mal. Eine gelöschte Zeile ist aber per Definition `ended` und nie `active` oder `planned`. Die Unterabfrage läuft deshalb nur noch für die nicht gelöschten Zeilen (einige hundert), als unkorrelierte `IN`-Unterabfrage; gelöschte Zeilen entscheidet `status` allein. Lokal mit 450.000 synthetischen Zeilen: `status=all&lifecycle=ended` von etwa 3,4 s auf 0,4 s, `lifecycle=active,planned` von etwa 0,1 s auf 0,02 s, bei identischen Ergebnissen.

### 7. Frontend

Die Lifecycle-Regeln liegen an einer Stelle (`src/lib/disruptionLifecycle.ts` in `oeffi-at/web`):

- `displayStatus`: deleted → beendet; Aufzug → aktiv; zukünftiger Start → geplant; `effective_end_time` vergangen und `last_seen_at` nicht später → beendet; Stille-Fallback → beendet; sonst aktiv.
- `isStaleDisruption`: nur `deleted` oder Stille auf `last_seen_at`. Nie `last_changed_at`. Das bloße Überschreiten von `effective_end_time` macht eine Meldung beendet, aber nicht veraltet. Der Hinweis „Diese Meldung ist nicht mehr aktuell" erscheint erst, wenn der Import sie wirklich `deleted` setzt.
- Veraltet impliziert immer beendet. „Aktiv" und der Veraltet-Hinweis können nicht gleichzeitig erscheinen.

### Kein Backfill

Bestehende Gruppenzeiten werden nicht auf Mitglieder kopiert, das würde Wissen erfinden. Ein fehlender Member-State bedeutet unbekannt: kein erwartbarer Ablauf, kein effektives Ende, also Guard-Schutz. Jeder noch gemeldete Eintrag erhält beim nächsten Tick seine echten Zeiten. Nicht mehr gemeldete Altmitglieder durchlaufen mit den nächsten akzeptierten Snapshots pending → absent.

## Konsequenzen

- Der Guard entscheidet über Gruppen auf echter Mitgliederinformation. Die konservative Sonderregel für Gruppen entfällt.
- Aus einer vollständig verschwundenen Störung ohne bekanntes Ende wird etwa einen Tick später `deleted`.
- Pro Tick kommen Schreibzugriffe auf `disruption_member_state` hinzu: je gesehenem Mitglied eine Zeile, nach einem akzeptierten Snapshot zusätzlich je fehlendem Mitglied.
- Die Lesepfade enthalten eine korrelierte Unterabfrage je Störung einer Seite.
- `aggregateGroupTimes()` bleibt reine Anzeige- und Versionslogik. Lifecycle-Code darf `disruptions.end_time`/`resume_time` nicht mehr lesen.

## Alternativen

- **Zeitspalten an `external_references`:** verworfen, da die Tabelle generisch ist (`entity_type`).
- **`retired_at` für „fehlt im Snapshot":** verworfen. Es würde Identitätsbruch und Feed-Lücke vermischen und die partielle Unique-Constraint aus ADR-0024 aushebeln.
- **Negative Information nach einem akzeptierten Snapshot:** verworfen, weil ein einzelner Flap-Tick ein Mitglied aus der Gruppe werfen würde, ohne dass der Guard anspricht.
- **`effective_end_time` gespeichert statt berechnet:** verworfen. Es müsste bei jeder Presence-Änderung nachgezogen werden, der Read-Pfad bräuchte trotzdem `last_seen_at`, und der Lifecycle-Filter bräuchte dennoch Zeitlogik zur Anfragezeit.

## Nachtrag (2026-12-04): Widersprüche und Testmeldungen aus dem Feed

Die Einzelanalyse aller Meldungen vom 2026-08-29 bis 2026-12-03 (Datenbank-Export) fand drei Eigenheiten des WL-Feeds. Die API bereinigt sie, nicht das Frontend.

1. **Ende vor Beginn** (6 Meldungen, etwa „Demonstration“ am 22.10. mit Beginn 16:00 und Ende 13:44, oder „1: Gleisbauarbeiten“ mit Beginn 27.10. und Ende 20.10.): Ein `end_time` vor dem eigenen `start_time` gilt als unbekannt. Das betrifft `effective_end_time` (`plausibleEndTime`, in SQL gespiegelt) und das öffentliche `end_time`. Gleiche Zeit bleibt gültig. Gespeichert wird weiter, was der Feed schickt, damit sich nichts am Content-Hash ändert und die Rohdaten erhalten bleiben.
2. **Testmeldungen** („72: Dies ist eine Testmeldung“, „E4: Testfall“, „Badner Bahn: Testfall“) und **Meldungen ohne Titel** (eine am 19.10.), zusammen 10 in sechs Monaten, werden nicht importiert (`isUnusableEntry` im WL-Adapter). Der ganze Titel nach dem Linienpräfix muss die Testformel sein, damit echte Meldungen wie „Testfahrten der U5“ bleiben. Bereits importierte Testmeldungen sind alle beendet und bleiben unverändert.
3. **Leerer Meldungstext** (4 Meldungen, etwa „5, 12: Beschädigte Oberleitung“): bleibt `description: ""`. Das Feld wird nicht nullable, weil die Clients einen leeren Text schon wie fehlenden behandeln und eine Vertragsänderung keinen Nutzen hätte.

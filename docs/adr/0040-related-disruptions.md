# ADR-0040: Verwandte Störungen — Verknüpfung statt Zusammenführung

- **Status**: Accepted
- **Datum**: 2026-09-27
- **Bezug**: [ADR-0037](./0037-slot-ids-event-identity.md), [ADR-0035](./0035-disruption-lifecycle-member-state.md)

## Kontext

WL beschreibt dasselbe reale Ereignis oft in mehreren Meldungen mit unterschiedlichem Text. Beispiel Linie 18 am 2026-09-27:

| Slug                                        | WL-Meldung                             | Text                                             |
| ------------------------------------------- | -------------------------------------- | ------------------------------------------------ |
| `18-veranstaltung-betrieb-ab-2026-09`       | 8 Haltestellen-Slots, Kat. 3           | „Veranstaltung / Betrieb ab Schlachthausgasse >" |
| `18-fahrtbehinderung-veranstaltung-2026-09` | 6 Haltestellen-Slots, Kat. 3, auch 11A | „Fahrtbehinderung / Veranstaltung"               |
| `18-18-veranstaltung-2026-09`               | Linien-Sammelmeldung `I…`, Kat. 2      | „18: Veranstaltung"                              |

ADR-0037 führt sie bewusst **nicht** zusammen. Eine inhaltliche Zusammenführung würde Linien, Haltestellen und Historien verschiedener Meldungen mischen; hier käme etwa 11A in die 18er-Meldung. Für Fahrgäste sind drei Einträge trotzdem verwirrend.

## Entscheidung

Die API **verknüpft** solche Störungen als abgeleitete Anzeige-Information. Nichts wird zusammengeführt.

### Regel (`domain/related-disruptions.ts`)

A und B (A ≠ B) sind verwandt, wenn **alle** Bedingungen gelten:

1. gleicher `kind`;
2. mindestens eine gemeinsame Linie (`disruption_impacts`);
3. beide nennen eine Ursache, und die Ursachen schneiden sich. Die Ursachen kommen aus `extractEventCauses` (ADR-0037: feingranular, Titel vor Beschreibung, keine Oberfamilien);
4. die Zeitfenster überlappen (`relationWindow`):
   - Beginn: `start_time`, sonst `first_seen_at`.
   - Ende einer beendeten Störung: `deleted_at`.
   - Ohne effektives Ende (ADR-0035): offen.
   - Sonst das spätere von effektivem Ende und letzter Sichtung. Eine Meldung, die nach ihrem angekündigten Ende noch geliefert wird, läuft weiter.

`is_news` ist **kein** Ausschluss: Eine Vorankündigung gehört zu dem Ereignis, das sie ankündigt.

Die Relation ist symmetrisch und **nicht transitiv**:

- Jede Störung listet nur ihre direkten Nachbarn.
- Es gibt keine Cluster-ID.
- Höchstens 10 Einträge, sortiert nach `start_time`, dann nach `public_id`.

### Nachtrag 2026-11-15: Phasen eines Vorfalls

Die Wiener Linien vergeben für jede Phase eines Vorfalls eine neue Meldung („Fahrtbehinderung in Richtung …“, danach „Nach einer Fahrtbehinderung kommt es zu unterschiedlichen Intervallen“). Startzeit, Titel und Linien bleiben dabei gleich. Nennt der Titel eine erkannte Ursache, verknüpft die Regel oben diese Phasen bereits. Bei Titeln ohne erkannte Ursache („U4: Betriebsstörung“, „46: Schadhafter PKW“, „74A: Ampelstörung“) blieben sie getrennt.

A und B sind deshalb **auch** verwandt, wenn alle Bedingungen gelten (`isSameIncidentPhase`):

1. gleicher `kind`;
2. gleiche `start_time` auf die Minute;
3. gleicher Titel;
4. dieselben Linien (gleiche Menge, mindestens eine);
5. keine der beiden ist ein Haltestellenhinweis ([ADR-0044](./0044-stop-notice-events.md)). „Züge halten“ an zwei Haltestellen einer Linie ist nicht ein Vorfall in zwei Phasen; diese Hinweise haben ihre eigene Ereignis-Verknüpfung.

`shared_causes` ist dann leer, sofern der Titel nicht zufällig eine Ursache nennt. Eine erkannte Ursache und die Fensterprüfung braucht dieser Fall nicht.

Die Ursachenliste (`event-cause.ts`) bleibt unverändert. Sie entscheidet auch über die Ereignis-Identität im Import (ADR-0037); „Betriebsstörung“ dort als Ursache aufzunehmen, hätte diese Entscheidung mit verändert.

Beleg am Live-Feed vom 13. bis 15.11.2026 (191 Meldungen der Kategorie „Störung Lang“): 45 Paare mit gleicher Startminute, gleichem Titel und gleichen Linien. 41 waren bereits über eine gemeinsame Ursache verknüpft, 4 kommen neu hinzu (zweimal Betriebsstörung, Schadhafter PKW, Ampelstörung).

### Umsetzung

- `disruptions-read-repository.ts#loadRelated` ermittelt die Verknüpfungen für eine ganze Seite in **einer** Abfrage. Die Parameterzahl ist konstant (`unnest` über Arrays, keine IN-Liste; vgl. Issue #27).
- Die SQL-Abfrage grenzt die Kandidaten nur grob ein: gleicher `kind`, gemeinsame Linie, zeitliche Obermenge, kein deaktivierter Provider. Entschieden wird ausschließlich in der puren Funktion `findRelated`.
- Die Verknüpfung ist unabhängig von den Filtern der Liste. Eine verwandte Störung darf auf einer anderen Seite oder außerhalb des Lifecycle-Filters liegen.
- Die Feeds laden sie nicht (`withoutRelated`).

### Vertrag

Neues Feld `related` an `Disruption` für Liste, Detail und Stations-Störungen des Monitors. Das Feld ist additiv und immer vorhanden, notfalls leer:

```
related: [{ id, title, kind, is_news, status, start_time, effective_end_time,
            shared_lines: string[], shared_causes: EventCause[] }]
```

Die Cache-Keys für Liste (`list:v2`), Detail (`detail:v2`) und Stations-Störungen (`disruptions:v4`) wurden versioniert, damit nach dem Deploy keine Antworten ohne `related` aus dem Cache kommen.

## Konsequenzen

- **Frontend (`oeffi`, eigener Auftrag):** Es kann verwandte Meldungen gemeinsam darstellen, etwa gruppiert auf der Linienseite oder mit dem Hinweis „gehört zu …" im Detail. Wie das aussieht, entscheidet das Frontend.
- **Keine Wirkung auf Daten:** Import, Historie, Gruppierung, Slugs und Feeds bleiben unverändert.
- **Grenzen:**
  - Ohne erkannte Ursache gibt es keine Verknüpfung („Züge halten", „Betriebsstörung").
  - Gleiche Ursache, gleiche Linie und überlappende Zeit ist eine Heuristik. Zwei unabhängige Baustellen auf derselben Linie werden verknüpft, wenn sich ihre Zeiträume überschneiden.
  - Die Relation ist bewusst nicht transitiv. Das Frontend muss eine Gruppierung, falls gewünscht, selbst bilden und dabei beachten, dass A–B und B–C nicht A–C bedeutet.

## Nachtrag (2026-11-19): Reihenfolge, Wiederholungen und Art der Verknüpfung

Auf Seiten wie „Gleisbau 25/26/27/N20" standen bis zu zehn fast gleiche Einträge, weil derselbe Haltestellenhinweis täglich neu angelegt wurde (siehe ADR-0024, Nachtrag 2026-11-19). Die Liste war nach Beginn aufsteigend sortiert, das Aktuelle stand also am Ende oder fiel ganz heraus.

- **Reihenfolge:** aktive vor beendeten, dann neuester Beginn zuerst, dann Id.
- **Wiederholungen:** Wortgleiche Einträge (Titel, Beschreibung, Linienmenge) werden **vor** dem Kürzen auf zehn zu einem Eintrag zusammengefasst. Es bleibt der relevanteste (aktiv, sonst neuester); `repeat_count` sagt, für wie viele er steht.
- **Art der Verknüpfung:** `relation` ist `shared_cause` oder `incident_phase`.
- **Haltestellenhinweis:** `is_stop_notice` (ADR-0044), damit das Frontend Hinweise getrennt gruppieren kann.

Alle Felder sind additiv und immer vorhanden:

```
related: [{ …, relation: 'shared_cause' | 'incident_phase',
            is_stop_notice: boolean, repeat_count: number }]
```

Die Cache-Keys wurden versioniert (`list:v6`, `detail:v6`, `disruptions:v8`).

## Nachtrag (2026-11-20): Phasen eines Vorfalls werden eine Störung

### Kontext

Meldung zu `12-verkehrsunfall-2026-11-20` und `12-verkehrsunfall-2026-11-20-2`: zwei Seiten mit gleichem Titel „12: Verkehrsunfall“, gleichem Beginn (17:05) und gleicher Linie. Laut Live-API hatten die Wiener Linien beide Phasen um 17:20 im selben Tick ausgegeben („Fahrtbehinderung in Richtung Josefstädter Straße U … Grund: Verkehrsunfall“ und „Nach einer Fahrtbehinderung kommt es zu unterschiedlichen Intervallen“). Die erste verschwand um 17:25, die zweite lief weiter. Die Texte unterscheiden sich, also auch der Grouping-Key (ADR-0015), und jede Phase wurde eine eigene Störung. Verknüpft waren sie nur über `related` (`incident_phase`). Für Leser:innen ist das ein Duplikat.

### Entscheidung

Akute Phasen eines Vorfalls werden zu einer Störung zusammengelegt (`domain/incident-phase-merge.ts`, `incident-phase-merge-repository.ts`):

- **Wer:** Störungen der Art `disruption`, die nach `isSameIncidentPhase` Phasen voneinander sind (gleicher Titel, gleiche Startminute, gleiche Linienmenge, kein Haltestellenhinweis), ohne `is_stop_change` und ohne News. Baustellen bleiben getrennt: Zwei Baustellenmeldungen mit gleichem Titel und Beginn können verschiedene Abschnitte mit verschiedenem Ende beschreiben. `related` verknüpft sie weiter.
- **Wohin:** Ist genau eine Phase aktiv, bleibt sie; sie trägt den aktuellen Text, die lebenden Referenzen und die Übersetzungen. Sind alle beendet, bleibt die zuletzt beendete, mit der der Vorfall endete. Sind mehrere aktiv, passiert noch nichts; das klärt der Tick, in dem eine endet.
- **Wie:** wie der Follow-up-Merge (ADR-0024, Nachtrag 2026-11-19). Slugs der eingelegten Phasen leiten per 301 weiter, Bestätigungen werden addiert, Versionen werden angehängt: zuerst die der eingelegten Phasen in der Reihenfolge, in der sie liefen (zuerst gesehen, dann zuerst beendet), dann die eigenen, neu nummeriert. Die „beendet“-Versionen der eingelegten Phasen fallen weg, denn der Vorfall ging weiter. Die Referenzen der eingelegten Phasen hängen danach an der verbleibenden Störung, sind aber **retired** (ADR-0024): Ein aktives Mitglied mit anderem Text würde sonst beim nächsten Tick den Kill-Group-Check (ADR-0028) auslösen und die Störung wieder aufspalten.
- **Wann:** am Ende jedes gruppierten Imports, nach Beendigung und Duplikat-Konsolidierung, in derselben Transaktion. Betrachtet werden aktive Störungen und solche, die in der letzten Stunde beendet wurden, samt allen Störungen derselben Startminute.
- **Altbestand:** `pnpm db:merge-incident-phases` bzw. `node dist/platform/database/cli/merge-incident-phases.js` (Dry-Run als Standard, `--force` schreibt, `--json` gibt den Plan aus). Gleicher Code, gleiche Regel.

Gelöscht werden nur Zeilen, deren Inhalt in der verbleibenden Störung weiterlebt. Einen Deletion-Guard braucht der Schritt deshalb nicht.

### Konsequenzen

- Pro Vorfall eine Seite; der Verlauf zeigt die Phasen nacheinander.
- Das verbleibende Slug ist das der aktuellen bzw. letzten Phase, nicht das älteste. Alte Slugs bleiben per 301 erreichbar.
- `relation: 'incident_phase'` taucht in `related` nur noch auf, solange mehrere Phasen gleichzeitig aktiv sind, und bei Baustellen.
- Stichprobe Live-API (akute WL-Störungen 18.–20.11.2026, unvollständig gelesen): 11 Vorfälle mit `incident_phase`, darunter 12 Verkehrsunfall, 18 Rettungseinsatz, U1/U2 Betriebsstörung, 43 Polizeieinsatz, 60A Fremder Verkehrsunfall (drei Phasen). In allen Fällen war eine Phase „Fahrtbehinderung … Grund …“ bzw. „Betrieb nur zwischen …“ und die andere „Nach einer Fahrtbehinderung kommt es zu unterschiedlichen Intervallen“; kein falscher Treffer.
- Grenze: Zwei verschiedene akute Vorfälle mit gleichem Titel, gleicher Startminute und gleichen Linien würden zusammengelegt. Der Dry-Run der CLI listet jeden Fall zur Prüfung.

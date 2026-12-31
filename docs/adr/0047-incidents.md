# ADR-0047: Vorfälle — mehrere Meldungen eines Ereignisses auf einer Seite

- **Status**: Accepted
- **Datum**: 2026-11-20
- **Bezug**: [ADR-0015](./0015-duplicate-consolidation.md), [ADR-0028](./0028-group-split.md), [ADR-0040](./0040-related-disruptions.md) (Nachtrag 2026-11-20), [ADR-0043](./0043-disruption-statistics.md), [ADR-0044](./0044-stop-notice-events.md)

## Kontext

Die Wiener Linien beschreiben einen akuten Vorfall oft mit mehreren Meldungen, die gleichzeitig laufen. Beobachtet in der Live-API vom 18. bis 20.11.2026:

| Fall | Muster                                     | Beispiel                                                                |
| ---- | ------------------------------------------ | ----------------------------------------------------------------------- |
| 1    | Phasen nacheinander, gleicher Titel        | 62: Rettungseinsatz, 18.11.                                             |
| 2    | beide Phasen im selben Import              | 12: Verkehrsunfall, 20.11.                                              |
| 3    | mehr als zwei Phasen                       | 60A: Fremder Verkehrsunfall, 18.11.                                     |
| 4    | zwei Phasen parallel aktiv                 | 57A: Demonstration, 20.11.                                              |
| 5    | gemeinsame Meldung, danach je Linie weiter | „25, 26: Polizeieinsatz“, dann „25: Polizeieinsatz“ und „26: …“, 20.11. |
| 6    | gemeinsame Meldung ohne Folgemeldungen     | „5, 12: Schadhaftes Fahrzeug“, 19.11.                                   |
| 7    | Haltestellenhinweis zum selben Vorfall     | „Fahrtbehinderung / wegen Polizeieinsatz“, 20.11.                       |
| 8    | zwei echte Vorfälle, gleicher Titel/Minute | nicht beobachtet                                                        |

Eine Disruption ist genau ein Text. Meldungen mit verschiedenem Text dürfen nicht an einer Disruption hängen, sonst trennt der Kill-Group-Check (ADR-0028) sie beim nächsten Import wieder. Der Nachtrag 2026-11-20 zu ADR-0040 legt gleichnamige Phasen zusammen, aber erst, wenn alle bis auf eine beendet sind. Fall 4 und 5 bleiben damit genau in der Zeit, in der Fahrgäste nachsehen, mehrere Seiten. In Fall 5 steht eine Stunde lang eine beendete Seite „25, 26“ neben zwei aktiven Seiten „25“ und „26“.

## Entscheidung

Über den Disruptions gibt es eine Ebene **Vorfall** (`incidents`). Jede Meldung bleibt eine eigene Disruption mit eigenem Text, eigener Historie und eigenem Slug; der Vorfall bündelt sie.

### Regel (`domain/incidents.ts`)

Zwei Meldungen gehören zum selben Vorfall, wenn

1. beide akute Störungen sind: `kind = disruption`, kein Haltestellenhinweis (ADR-0044), keine Ersatzhaltestelle, keine News;
2. sie in derselben Minute beginnen;
3. ihr Titel ohne Linienpräfix gleich ist. „25, 26: Polizeieinsatz“ und „25: Polizeieinsatz“ ergeben beide „Polizeieinsatz“. Das Präfix zählt nur, wenn es genau die eigenen Linien nennt;
4. sich ihre Linien überschneiden.

Die Zugehörigkeit ist transitiv: In Fall 5 verbindet „25, 26“ die Meldungen „25“ und „26“. Ein Vorfall entsteht erst ab zwei Meldungen; eine einzelne Meldung hat keinen. Bleibt nur eine übrig (etwa nachdem gleichnamige Phasen zusammengelegt wurden), wird der Vorfall aufgelöst.

Damit landen die Fälle 1 bis 5 in je einem Vorfall, Fall 6 braucht keinen. Haltestellenhinweise (Fall 7) gehören nicht dazu; sie hängen wie bisher über `related` und `stop_notice.group` an ihrer Meldung. Fall 8 würde zusammengefasst; der Dry-Run der Wartungs-CLI listet jeden Vorfall, sodass solche Fälle auffallen.

### Speicherung

- Tabelle `incidents` (`public_id`, `provider_id`, `title` ohne Präfix, `start_time`) und Spalte `disruptions.incident_id` (Migration `20261120120000`).
- `public_id` ist der Slug der zuerst gesehenen Meldung. Er bleibt als Seite (oder Weiterleitung) erreichbar.
- Der Import ordnet am Ende jedes gruppierten Laufs zu, in seiner Transaktion, nach dem Zusammenlegen der Phasen (`incident-repository.ts`). Betrachtet werden die Startminuten aktiver und in der letzten Stunde beendeter Meldungen.
- Den Altbestand ordnet `assign-incidents` zu (Dry-Run, `--force`). Die CLI ändert keine Disruption, Historie oder Slug.

### API (additiv)

- `Disruption.incident`: Slug, `title` ohne Präfix, `full_title` im WL-Format („25, 26: Polizeieinsatz“), alle `lines`, `status` (aktiv, solange eine Meldung aktiv ist), `start_time`, `end_time` und alle Meldungen (`disruptions`) mit aktuellem Text, Linien und Zeiten. `null` ohne Vorfall.
- `related` wiederholt die übrigen Meldungen desselben Vorfalls nicht mehr.
- `GET /v1/disruptions?group=incident`: ein Eintrag pro Vorfall. Unter den Meldungen, die alle übrigen Filter erfüllen, steht die aktive, sonst die zuletzt beendete. Zählung und Paginierung sind pro Eintrag.
- `GET /v1/disruptions/stats` zählt einen Vorfall einmal, in `top_lines` einmal je Linie einer seiner Meldungen.

### Titel

Die Vorfallseite zeigt als Überschrift die Ursache ohne Linienpräfix („Polizeieinsatz“), die Linien als Chips daneben. Der Seitentitel wird im WL-Format gebildet (`full_title`). Den Titel ohne Präfix haben alle Meldungen eines Vorfalls gemeinsam, er ist also immer eindeutig, auch ohne gemeinsame Meldung. Der Titel der gemeinsamen Meldung würde in Fall 5 eine Meldung benennen, die nach fünf Minuten beendet ist.

## Konsequenzen

- Eine Meldung, ein Text, eine Historie bleiben unverändert. Import, Kill-Group-Check, Zusammenlegen der Phasen und Übersetzungen arbeiten weiter je Disruption.
- Die Statistik zählt Ereignisse statt Meldungen; Zahlen für Zeiträume mit solchen Vorfällen sinken, sobald `assign-incidents --force` gelaufen ist.
- `incident.title` wird nicht übersetzt. Für Englisch nimmt das Frontend die übersetzten Titel der Meldungen oder zeigt den deutschen Titel.
- Das Frontend (eigener Auftrag in `oeffi-at/web`) zeigt unter `/stoerung/<slug>` den Vorfall: Titel, Linien und Status oben, darunter die aktuellen Meldungen je Linie, ein gemeinsamer Verlauf und die Haltestellenhinweise. Die Slugs der Meldungen leiten auf den Vorfall-Slug weiter. Liste und Startseite nutzen `group=incident`.

## Alternativen

- **Alle Meldungen in eine Disruption legen** (Variante „in die erste Linie“, PR #88): verworfen. Gleichzeitig aktive Meldungen mit verschiedenem Text widersprechen ADR-0028, und die zweite Linie bliebe außen vor.
- **Folgemeldungen nach dem Ende in die gemeinsame Seite legen**: wirkt erst nach Stunden, die Zeit mit mehreren Seiten bleibt.
- **Titel der gemeinsamen Meldung als Vorfalltitel**: fehlt in den Fällen 1 bis 4 und ist in Fall 5 nach Minuten beendet.

## Nachtrag (2026-12-04): WL-Ereignisnummer, „Badner Bahn“ und Rufbus im Titelpräfix

Eine Einzelanalyse aller Meldungen vom 2026-08-29 bis 2026-12-03 (Datenbank-Export) hat gezeigt, dass die Regel oben viele Vorfälle nicht bildet:

- **Meldungen je Linie ohne gemeinsame Meldung.** WL meldet ein Ereignis oft nur je Linie, etwa „1: Demonstration“, „D: Demonstration“ und „71: Demonstration“. Die Meldungen teilen keine Linie, also verbindet Regel 4 sie nicht. Das betraf 201 Ereignisse mit 494 Meldungen.
- **Titel ändert sich.** Bei U-Bahn-Störungen kommt zuerst „U2: Verspätungen“ und danach als Folgemeldung „U2: Schadhaftes Fahrzeug“. Dann greift Regel 3 nicht.
- **Linien kommen später dazu.** Ein Beispiel ist „60: Betriebsstörung“ um 12:00 und unter derselben Nummer „52, 10: Betriebsstörung“ um 14:45. Dann greift Regel 2 nicht.
- **„Badner Bahn“ im Präfix.** Die Linie heißt `WLB`, in älteren Zeilen `LB` (ADR-0048). Deshalb zählte das Präfix nicht, und „1, Badner Bahn: Verkehrsunfall“ bildete keinen Vorfall mit „1: Verkehrsunfall“. Das betraf 16 Ereignisse.

WL vergibt je Ereignis eine Nummer (`name` im Feed, etwa `I20261120-0007`). Folgemeldungen tragen dieselbe Nummer mit `-F01`, `-F02` und so weiter. Die Nummer steht bereits in `external_references`.

**Ergänzung der Regel** (`domain/incidents.ts`):

5. Zwei akute Meldungen (Regel 1) gehören auch dann zum selben Vorfall, wenn eine ihrer externen IDs dieselbe WL-Ereignisnummer ergibt (`wlEventNumber`, ohne `-Fnn`) und sie höchstens zwölf Stunden auseinander beginnen. Startminute, Titel und Linien spielen dann keine Rolle. IDs von Haltestellenanzeigern (`R…`) sind keine Ereignisnummern. Die zwölf Stunden gelten je Paar, nicht ab der ersten Meldung. Eine Kette von Folgemeldungen unter derselben Nummer kann also länger als zwölf Stunden laufen. Das ist gewollt, weil die Nummer das Ereignis bezeichnet; das Fenster trennt nur Meldungen, die weit auseinanderliegen und kein Zwischenglied verbindet.
6. Im Titelpräfix zählen „Badner Bahn“ und `LB` als `WLB` und „Rufbus N91“ als `N91R`.

Beide Verbindungen sind transitiv, genau wie bisher.

**Titel und Beginn des Vorfalls:** Die Mitglieder können jetzt verschieden heißen. Der Vorfall übernimmt deshalb den Titel der zuletzt gesehenen Meldung, weil die Folgemeldung die Ursache genauer nennt („Schadhaftes Fahrzeug“ statt „Verspätungen“). Als Beginn gilt der früheste Beginn aller Mitglieder. Bei bestehenden Vorfällen gleicht der Import beides an. Der Slug bleibt der der zuerst gesehenen Meldung.

**Kandidaten im Import:** Neben den Meldungen der verankerten Startminuten lädt der Import jetzt zwei weitere Gruppen. Erstens alle Meldungen mit derselben Ereignisnummer, auch wenn sie in einer anderen Minute begonnen haben oder vor mehr als einer Stunde beendet wurden. Zweitens alle übrigen Mitglieder der Vorfälle, die dabei berührt werden. Sonst würde ein Mitglied ohne seine Partner beurteilt und abgelöst.

**Nachrechnung mit dem Export:** Im Zeitraum gab es 7.385 akute Meldungen. Nach der bisherigen Regel liegen 1.171 davon in 347 Vorfällen, nach der ergänzten Regel 1.628 in 529 Vorfällen. Zehn Vorfälle haben Mitglieder mit verschiedenem Titel, und alle zehn sind laut WL dasselbe Ereignis: „U2: Verspätungen“ und „U2: Schadhaftes Fahrzeug“, „9: Gegenstände auf der Fahrbahn“ und „9: Gegenstand auf der Fahrleitung“, „U2: Polizeieinsatz“ und „U2: Rettungseinsatz“. Der größte Vorfall hat neun Meldungen.

**Altbestand:** Nach dem Deploy ordnet `pnpm db:assign-incidents` (zuerst als Dry-Run, dann mit `--force`) die bisherigen Meldungen neu zu. Die Statistik zählt danach weniger Ereignisse (siehe Konsequenzen).

**Verworfen:** Ein Vorfall allein über die Ereignisnummer, ohne die Titelregel. Altdaten (`group:N`, `raw:N`) und Meldungen, bei denen WL für dasselbe Ereignis zwei Nummern vergibt, brauchen die Titelregel weiterhin.

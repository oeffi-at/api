# ADR-0044: Haltestellenhinweise — Ereignis-Verknüpfung und im Text genannte Linien

- **Status**: Accepted — Regel für `group` am 2026-11-16 ersetzt, siehe [Nachtrag](#nachtrag-2026-11-16-zuordnung-zur-meldung-statt-nähe-und-text)
- **Datum**: 2026-11-15
- **Bezug**: [ADR-0023](./0023-monitor-station-disruption-correlation.md), [ADR-0027](./0027-public-disruption-location-scope.md), [ADR-0031](./0031-terse-short-disruption-enrichment.md), [ADR-0040](./0040-related-disruptions.md)

Schwellwert und Regel sind unten am Live-Feed belegt und können ohne Datenänderung angepasst werden.

## Kontext

Die Quellkategorie 3 der Wiener Linien („Störung Kurz“) sind die Texte der Anzeiger an einzelnen Haltestellen. Zwei Eigenschaften machen sie neben echten Störungsmeldungen schwer lesbar:

1. **Ein Vorfall, viele Meldungen.** Die Quelle legt je Steig eine eigene Meldung an (`R<RBL>-<Linie>`) und verknüpft sie nicht. Am 2026-11-15 standen zu den Gleisbauarbeiten in der Donaufelder Straße mehr als zehn Hinweise im Feed.
2. **Die Linie ist die des Steigs.** `relatedLines` nennt die Linie, an deren Steig der Text läuft, nicht die betroffene: Steig der Linie 25, Text „Ersatzbus 26E hält …“. Bei 5 von 33 Hinweisen fehlte `relatedLines` ganz (ADR-0031).

`related` (ADR-0040) hilft hier kaum: Es verlangt eine gemeinsame Linie **und** eine erkannte Ursache im Text. Hinweise wie „Busse halten / Hoßplatz 11“ nennen keine.

Das Frontend bündelte die Hinweise deshalb im Browser über gleiche Haltestelle oder gleichen Text. Das ist grob und steht anderen Abnehmern (Feeds, Einbettungen) nicht zur Verfügung.

## Entscheidung

Die API liefert für jeden **aktiven** Haltestellenhinweis ein abgeleitetes Feld `stop_notice`. Es ist eine Anzeige-Information wie `related`: Nichts wird zusammengeführt, jede Meldung behält ID, Text und Historie.

```
stop_notice: null | { group: string, mentioned_lines: string[] }
```

`null` für alles andere: andere Kategorien, News, beendete Hinweise, andere Provider.

### Regel (`domain/stop-notice-groups.ts`) — ersetzt, siehe Nachtrag

Ein Haltestellenhinweis ist eine Meldung des Providers `wiener-linien` mit `category_id` 3, die keine News ist.

Zwei Hinweise sind **verbunden**, wenn eine der Bedingungen gilt:

1. **Gleicher Text.** Verglichen ohne Zeilenumbrüche, Liniennummern und Fahrzeugwörter („Ersatzbus hält …“ = „Ersatzbus 26E hält …“).
2. **Gleichzeitig und nah.** Ihre Zeitfenster überlappen, und mindestens zwei ihrer Haltestellen liegen höchstens 600 m auseinander (`STOP_NOTICE_MAX_DISTANCE_M`, Luftlinie). Ein unbekannter Beginn oder ein unbekanntes Ende ist auf dieser Seite offen. Die Haltestellen kommen aus `provider_meta.relatedStops` über `monitor_platforms` und `monitor_stations`, mit denselben Sichtbarkeitsregeln wie ADR-0027.

Die Verbindung ist **transitiv**: Bauarbeiten entlang einer Strecke werden Haltestelle für Haltestelle zu einem Ereignis. `group` ist die öffentliche ID der Meldung mit der kleinsten internen ID des Ereignisses und bleibt gleich, solange dieses Ereignis läuft. Ein Hinweis ohne Partner ist seine eigene Gruppe. Ein Hinweis ohne auflösbare Haltestelle wird nur über den Text verbunden.

**Überlappung statt Gleichheit des Zeitfensters.** In der Quelle tragen die Hinweise eines Vorfalls dasselbe Zeitfenster. Die öffentliche Zeile eines Hinweises, der an mehreren Steigen läuft, trägt aber aggregierte Zeiten (frühester Beginn, ADR-0035). Gleiche Fenster in der Quelle sind hier also nicht mehr gleich.

**Zeit allein reicht nicht.** Am 2026-11-15 lagen im selben Fenster dreizehn Hinweise aus Floridsdorf, einer der Linie 1 in Favoriten und einer der Linie 80A am Praterstern.

### Im Text genannte Linien

`mentioned_lines` sind die Liniennamen, die der Text nach „Linie“, „Linien“ oder „Ersatzbus“ nennt, auch als Aufzählung („Linien 25 und 26“), beschränkt auf Namen, die es in `lines` gibt, in der Reihenfolge der Nennung. Hausnummern („Bessemerstraße 1-3“) und unbekannte Namen zählen nicht.

Das ist **keine Aussage über die Ursache**. Ein Text kann eine Linie als bloße Ortsangabe nennen („Züge halten bei Linie 31“). Das Feld sagt: Dieser Text nennt diese Linie. In der Praxis ist es meist die betroffene.

### Umsetzung

- `disruptions-read-repository.ts#loadStopNotices` lädt **alle** aktiven Hinweise in einer Abfrage, weil die Gruppierung den ganzen Bestand braucht und nicht nur die Seite. Das sind einige Dutzend Zeilen. Die Abfrage läuft nur, wenn die Seite mindestens einen aktiven Hinweis enthält.
- Unabhängig von den Filtern der Liste, wie `related`: Die übrigen Hinweise eines Ereignisses dürfen auf einer anderen Seite liegen.
- Die Feeds laden es nicht (`withoutRelated`).
- Cache-Keys von Liste, Detail und Haltestellen-Störungen erhöht.

### Beleg am Live-Feed (2026-11-15, 23 öffentliche Hinweise)

Mit 600 m entstehen 11 Ereignisse:

- 7 Hinweise um Floridsdorf, Hoßplatz, Fultonstraße und Carminweg (Ersatzbus 26E, „Linien 25 und 26 Betrieb ab Josef-Baumann-Gasse“);
- 4 Hinweise an der Josef-Baumann-Gasse (Donaufelder Straße, Tokiostraße);
- 4 Hinweise zum Gleisbau der Linie 1 um Knöllgasse, Davidgasse und Troststraße;
- 8 einzelne (5B Jägerstraße, 66A Grenzackerstraße, 37A Dresdner Straße, 74A St. Marx, 80A Praterstern, Neue Donau, Stadionbrücke, Parlament).

Zwischen 400 m und 600 m ändert sich das Ergebnis nicht. Bei 900 m verschmelzen die beiden Floridsdorfer Gruppen, was fachlich stimmen dürfte, aber auch zwei voneinander unabhängige Einzelhinweise. 600 m ist deshalb die vorsichtige Wahl: Es trennt eher einen Vorfall in zwei Ereignisse, als zwei Vorfälle zu einem zu machen.

## Konsequenzen

- **Frontend (`oeffi`, eigener Auftrag):** gruppiert nach `stop_notice.group` und kann `mentioned_lines` als betroffene Linien zeigen. Die Näherung im Browser entfällt, sobald die API mit dem Feld ausgerollt ist.
- **Keine Wirkung auf Daten:** Import, Historie, Gruppierung, Slugs und Feeds bleiben unverändert. Keine Migration.
- **Vertrag:** additiv, `openapi/openapi.json` neu erzeugt.
- **Kosten:** eine zusätzliche Abfrage je Listen- oder Detailantwort, die einen aktiven Hinweis enthält.
- **Grenzen:**
  - Die Verknüpfung ist abgeleitet, nicht aus der Quelle. Zwei unabhängige Vorfälle an benachbarten Haltestellen zur selben Zeit werden ein Ereignis. Das Frontend zeigt deshalb weiter jeden Hinweis einzeln.
  - Der Schwellwert ist an einem Tag belegt, nicht über längere Zeit.
  - `group` wechselt, wenn die Meldung mit der kleinsten ID endet.
  - Nur aktive Hinweise. Das Archiv bekommt keine Ereignisse.

## Alternativen

- **ADR-0031 Option B (Linie über `monitor_platforms`).** Verworfen. Sie liefert die Linie des Steigs, also genau die Angabe, die an diesen Hinweisen irreführt, und nicht die betroffene. Sie würde außerdem ADR-0023 revidieren. ADR-0023 bleibt unberührt.
- **Nur gleiche Haltestelle oder gleicher Text (bisherige Näherung im Browser).** Verworfen: verbindet Bauarbeiten entlang einer Strecke nicht.
- **Gleiches Zeitfenster ohne Nähe.** Verworfen, siehe oben (80A am Praterstern).
- **Verknüpfung beim Import speichern.** Verworfen: Die Regel hängt vom ganzen aktuellen Bestand ab und müsste bei jedem Tick für alle Hinweise neu geschrieben werden. Zur Lesezeit bleibt sie ohne Datenänderung anpassbar, wie ADR-0040.

## Nachtrag 2026-11-16: Zuordnung zur Meldung statt Nähe und Text

Die Regel wurde später in Frage gestellt. Eine Prüfung über zwei Wochen des Live-Feeds (2026-11-02 bis -15, alle Status, 834 Haltestellenhinweise) hat das bestätigt: Nähe und gleicher Text haben 46 Gruppen aus voneinander unabhängigen Vorfällen gebildet. Durch die Transitivität wuchsen Gruppen über Haltestellen hinweg, die nichts miteinander zu tun hatten. Das ist dasselbe Muster, das [ADR-0037](./0037-slot-ids-event-identity.md) beim Import verworfen hat (semantische Bündelung nach Ort/Zeit).

### Neue Regel

`group` ist die öffentliche ID der Meldung, zu der der Hinweis gehört, sonst die eigene ID des Hinweises.

- **Zugehörige Meldung** (`stopNoticeParent`): unter den verwandten Meldungen nach [ADR-0040](./0040-related-disruptions.md) — gemeinsame Linie, gemeinsame erkannte Ursache, überlappende Zeit — die, die selbst kein Haltestellenhinweis ist und deren Beginn dem des Hinweises am nächsten liegt. Bei Gleichstand die kleinere öffentliche ID. Gewählt aus allen Kandidaten, vor der Kürzung von `related` auf 10.
- **Keine** Verbindung über Nähe, gleichen Text oder zwischen Hinweisen untereinander. Keine Transitivität: Ein Hinweis zeigt auf genau eine Meldung, Meldungen werden hier nicht verkettet.
- Ein Hinweis ohne erkannte Ursache („Busse halten / Hoßplatz 11“) oder ohne Linie bleibt einzeln.

`mentioned_lines` bleibt unverändert.

### Umsetzung

- `loadRelated` liefert zusätzlich je Hinweis die zugehörige Meldung aus denselben Kandidaten. Die eigene Abfrage aller aktiven Hinweise samt Haltestellen entfällt; `loadStopNotices` braucht nur noch die bekannten Liniennamen.
- `STOP_NOTICE_MAX_DISTANCE_M`, `distanceMeters` und `groupStopNotices` entfallen.
- Cache-Keys von Liste (`list:v5`), Detail (`detail:v5`) und Haltestellen-Störungen (`disruptions:v7`) erhöht.
- Vertrag: Form unverändert, nur die Beschreibung von `group` ändert sich.

### Beleg (gleiche zwei Wochen, je Tag 08:00, 13:00, 18:00 Uhr, 42 Zeitpunkte)

- 1178 aktive Hinweise, davon 711 ohne zugehörige Meldung — sie stehen einzeln.
- Gruppengrößen: 921 × 1, 31 × 2, 7 × 3, 42 × 4, 1 × 6.
- 14 Gruppen mit Haltestellen mehr als 1,5 km auseinander. Alle 14 sind ein Vorfall entlang seiner Linie, z. B. „18: Rettungseinsatz“ (Wildgansplatz bis Burggasse), „1, Badner Bahn: Rettungseinsatz“, „D: Gleisbauarbeiten Althanstraße“, „37, 38, 40, 41, 42: Verkehrsunfall“.
- 159 Hinweise gehören zu einer Meldung, die mehr als einen Tag früher begann. Alle bis auf einen sind Baustellen mit ihren Haltestellenhinweisen („Busse halten Bessemerstraße“ zu „N20: Gleisbauarbeiten ab 11.09.2026“).

### Grenzen

- Die Zuordnung ist so gut wie `related`. Fehlt dort die Ursache, bleibt der Hinweis einzeln, auch wenn er fachlich dazugehört („Bhf. Hütteldorf ÖBB-Ersatzbus für …“, „Busse halten Salvatorianerplatz“).
- Gehören Hinweise zu zwei Phasen eines Vorfalls (zwei Meldungen, gleicher Beginn), bilden sie zwei Gruppen, z. B. „9, 49: Gleisschaden“ und „49: Gleisschaden“ am 2026-11-13. Das Zusammenfassen der Phasen bleibt Sache der Anzeige, über `related`.
- Mehrere mögliche Meldungen hatten 231 von 834 Hinweisen. Die zeitlich nächste ist eine Näherung; die Quelle verknüpft nicht.

## Nachtrag 2026-12-02: Hinweise ohne Meldung

Linie 27 am 2026-12-02: „Fahrtbehinderung / wegen Stromstörung“ (14:58:59) und „Stromstörung / Betrieb ab Nordbrücke“ (14:59:30). Es gab keine Meldung für die ganze Linie. Weil jeder Hinweis seine eigene Gruppe war, zeigte die Startseite den Vorfall zweimal unter „Akut“.

**Ergänzung der Regel** (`stopNoticeParent`): Ein Hinweis ohne zugehörige Meldung bekommt als `group` einen anderen Hinweis, wenn dieser alle folgenden Bedingungen erfüllt:

- Er ist mit ihm verwandt nach [ADR-0040](./0040-related-disruptions.md), hat also eine gemeinsame Linie, eine gemeinsame erkannte Ursache und eine überlappende Zeit.
- Er ist noch aktiv.
- Er hat selbst keine zugehörige Meldung.
- Er hat höchstens 10 Minuten früher begonnen (`STOP_NOTICE_PARTNER_WINDOW_MS`).

Erfüllen das mehrere Hinweise, gilt der früheste. Bei gleichem Beginn entscheidet die kleinere öffentliche ID. Der früheste Hinweis zeigt auf sich selbst.

Die Ergänzung ist eng gefasst:

- Es gibt keine Kette über einen dritten Hinweis.
- Es gibt keine Verbindung über Nähe oder gleichen Text.
- Ein Hinweis ohne erkannte Ursache bleibt weiterhin einzeln.
- Eine Meldung hat immer Vorrang.

Ein später Hinweis, der mehr als 10 Minuten nach dem ersten beginnt, bleibt eine eigene Gruppe.

Cache-Keys `list:v8`, `detail:v8` und `disruptions:v9`. Die Form des Vertrags ist unverändert, nur die Beschreibung von `group` ist neu.

**Frontend:** Ein Hinweis, dessen `group` auf einen anderen Hinweis zeigt, gilt dort nicht mehr als eigenständig. Er wandert deshalb aus „Akut“ in „Hinweise an Haltestellen“. Unter dem ersten Hinweis eingeklappt erscheint er erst nach einer Anpassung von `groupWithRelated` (eigener Auftrag in `oeffi-at/web`).

**Nachprüfung** mit den Daten vom 2026-10-01 bis 2026-12-03 (rund 5700 Meldungen, 2034 Hinweise): Die Ergänzung hätte 430 Hinweise einem früheren Hinweis zugeordnet. Eine Durchsicht der Paare fand nur Hinweise desselben Vorfalls, typisch „Fahrtbehinderung / wegen Rettungseinsatz“ und „Rettungseinsatz / Betrieb ab …“ derselben Linie, Minuten auseinander. Eine Verbindung zwischen Bauarbeiten-Hinweisen kam nicht vor.

Eine Grenze zeigte die Durchsicht: Läuft ein Vorfall länger als 10 Minuten über immer neue Anzeiger, entstehen mehrere Gruppen. Ein Beispiel ist Linie 6 am 21.10. mit Hinweisen um 15:07, 15:12 und 15:17.

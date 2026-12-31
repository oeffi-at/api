# ADR-0032: `description_changed_at` — Textänderung getrennt von Datenänderung

- **Status**: Accepted
- **Datum**: 2026-09-18

## Kontext

Das Frontend zeigte in der Störungsliste "Update", sobald `last_changed_at` von `first_seen_at`
abwich. Live-Fall: `u6-u6-polizeieinsatz-2026-09-9` — `first_seen_at` 18:15:02, `last_changed_at`
18:20:02, `updates[]` mit genau einem Eintrag, dessen Text identisch zu `description` ist.

Ursache im Backend: `end_time` und `resume_time` sind Teil des Content-Hashs
(`domain/content-hash.ts`). Der Wiener-Linien-Feed schreibt beide für eine laufende Störung im
~5-Minuten-Takt neu, auch wenn sich der Text nicht ändert. Jede solche Änderung legt eine neue
`disruption_versions`-Zeile an und setzt `last_changed_at` — eine reine Zeitaktualisierung ist
für Leser:innen aber kein "Update" der Meldung. Die 330-s-Deduplizierung in `updates-dedup.ts`
greift nur im Detail-Endpoint und nur für aufeinanderfolgende gleiche Texte innerhalb des Fensters.

Die Liste liefert bewusst kein `updates[]` (siehe `disruptions-read-repository.ts`), das Frontend
kann in der Liste also nicht selbst prüfen, ob sich der Text geändert hat.

## Entscheidung

`Disruption` (Liste und Detail) erhält das additive Feld `description_changed_at: string | null`:
der Zeitpunkt der letzten Version, deren Text sich von der Vorgängerversion unterscheidet.
`null` bedeutet: Text seit `first_seen_at` unverändert.

- Berechnung zur Lesezeit (`loadDescriptionChangedAt` in `disruptions-read-repository.ts`) per
  Window-Funktion (`lag`) über `disruption_versions`, für die Ids der jeweiligen Seite gebündelt.
  Keine Migration, kein neuer Schreibpfad; gilt rückwirkend für alle bestehenden Versionen.
- Vergleich auf normalisiertem Text (Whitespace zusammengefasst, getrimmt) — dieselbe Regel wie
  `buildDisruptionEntries` im Frontend. A → B → A zählt als Änderung (jeder Schritt unterscheidet
  sich von seinem Vorgänger).
- `last_changed_at` bleibt unverändert und bedeutet weiter "irgendein Datenfeld hat sich
  geändert". Sortierung, Stale-Erkennung und "Aktualisiert vor …" im Frontend bleiben darauf
  gestützt; nur das Label "Update" folgt `description_changed_at`.

## Konsequenzen

- Additive Vertragsänderung: bestehende Clients bleiben funktionsfähig. Das Frontend zeigt ohne
  das Feld kein "Update" mehr, die API muss also vor dem Frontend ausgerollt werden.
- Zusatzkosten: eine gebündelte Abfrage pro Listenseite bzw. pro Detailaufruf, begrenzt durch
  `disruption_id`-Filter. Bei Störungen mit sehr vielen Versionen (vgl. ADR-0028) wächst die
  Window-Berechnung linear mit der Versionszahl dieser Störungen.
- Über die Legacy-Migration übernommene Störungen haben nur die migrierten Versionen als
  Grundlage; ihr Wert ist so gut wie deren Versionshistorie.

## Alternativen

- **Neue Spalte `description_changed_at`, im Schreibpfad gepflegt**: schnellere Lesezugriffe,
  braucht aber Migration + Backfill und einen zweiten Ort, der Textgleichheit bewerten muss.
  Bei Bedarf später nachrüstbar, ohne den Vertrag zu ändern.
- **`last_changed_at` nur bei Textänderung setzen**: würde Stale-Erkennung und Sortierung
  (die echte Datenänderungen wie verschobene Endzeiten brauchen) verfälschen.
- **Frontend-Schwellwert auf `last_changed_at - first_seen_at`**: unzuverlässig, die
  5-Minuten-Änderungen laufen nur später weiter.
- **`updates[]` in die Liste aufnehmen**: bläht die Listenantwort auf und widerspricht der
  bewussten Listen-/Detail-Trennung.

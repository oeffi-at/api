# ADR-0050: Aktionstexte von Hand kennzeichnen

- Status: Accepted
- Datum: 2026-12-04

## Kontext

Die Wiener Linien zeigen auf den Haltestellenanzeigern auch Aktionen, die keine Störung sind. Am 2026-11-25 stand „Kein Platz für Gewalt“ auf etwa 75 Anzeigern, in der Adventzeit kommen Texte wie „Frohe Weihnachten“ dazu. Im Feed sind das gewöhnliche Haltestellenhinweise (Kategorie 3). Seit #90 legt der Import sie zu einer Störung zusammen, sie erscheinen aber weiter als Hinweis an jeder Haltestelle.

Eine automatische Erkennung ist unsicher: Die Texte ändern sich jedes Jahr, und eine Liste von Stichworten trifft auch echte Hinweise. Solche Texte werden deshalb von Hand gekennzeichnet.

## Entscheidung

- Neue Tabelle `campaign_titles` (`provider_id`, `title_key`, `title`, `marked_at`). Der Schlüssel ist der normalisierte Titel (`campaignTitleKey`): Kleinschreibung, alles außer Buchstaben und Ziffern wird zu einem Leerzeichen. So passt „Kein Platz für\nGewalt“ ebenso wie „Kein Platz für ---- Gewalt ----“.
- Die Kennzeichnung gilt für jede Störung mit diesem Text, auch für frühere und spätere. Sie wirkt sofort beim Lesen, kein Import und keine Datenänderung nötig, und lässt sich zurücknehmen.
- Die API liefert das neue Feld `is_campaign` (additiv) in Liste und Detail. Die Störung selbst bleibt unverändert, ebenso `kind`, `stop_notice` und die Statistik.
- Gesetzt wird über `mark-campaign` (Dry-Run, `--force`, `--undo`, `--list`) und das Wartungsmenü.

## Folgen

- Das Frontend zeigt gekennzeichnete Texte einmal als Aktion und nicht an jeder Haltestelle (Task V6b).
- Statistik und Feeds: siehe Nachtrag 2026-12-05.

## Verworfen

- **Automatische Erkennung über Stichworte:** zu unsicher, siehe Kontext.
- **Kennzeichnung über den Gruppierungsschlüssel:** Der hängt auch von Text, Kategorie und Priorität ab. Schon eine kleine Änderung des Begleittexts würde die Kennzeichnung verlieren.
- **Eigene `kind` „campaign“:** Das wäre eine nicht additive Vertragsänderung und würde Reklassifizierung und Historie berühren.

## Nachtrag 2026-12-05: nicht in Statistik und Feeds

Gekennzeichnete Aktionen zählen nicht in der Statistik (`GET /v1/disruptions/stats`) und erscheinen nicht in den Feeds (`/v1/feeds/disruptions.rss` und `.atom`). Eine Aktion ist keine Störung und verfälscht dort das Bild. Die Kennzeichnung wirkt auch hier sofort und rückwirkend (`campaignDisruptionIds`, gleicher Abgleich wie beim Lesen). Liste und Detail liefern Aktionen weiter mit `is_campaign: true`.

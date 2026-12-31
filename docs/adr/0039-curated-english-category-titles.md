# ADR-0039: Kuratierte englische Kategorietitel (`category.title_en`)

- **Status**: Accepted
- **Datum**: 2026-09-27
- **Bezug**: [ADR-0009](./0009-oebb-category-and-state-mapping.md), [ADR-0034](./0034-machine-translation-enrichment.md)

## Kontext

Die englische Oberfläche von `oeffi-at/web` zeigt die Kategorie einer Störung, etwa auf der Detailseite. Kategorietitel gibt es nur auf Deutsch („Aufzugsservice“, „Störung Kurz“). Sie stammen aus den Quellfeeds (`upsertCategories()` für Wiener Linien) oder aus festen Seeds (`-1`, `-2`, `-3`). Das Frontend soll Backend-Daten nicht selbst übersetzen.

Die Menge ist klein und stabil. Aktuell liefern die Feeds `1`, `2`, `3`, `13296` und `-1`, dazu kommen `-2`/`-3` von ÖBB. Migrierte Legacy-Störungen verweisen zusätzlich auf rund 20 historische Wiener-Linien-Kategorien.

## Entscheidung

- `category` in `Disruption` und die Einträge von `GET /v1/categories` bekommen das additive Feld `title_en: string | null`.
- Die Werte sind **kuratiert** und stehen im Code (`src/modules/disruptions/domain/category-title-en.ts`). Sie sind nicht maschinell übersetzt: Es gibt keinen Translator-Aufruf und keine Provenienz, und die Kennzeichnung aus ADR-0034 entfällt.
- Jeder Eintrag ist an den deutschen Titel gebunden, für den er geschrieben wurde. Stimmen ID und Titel nicht mehr überein, liefert die API `null`. Das passiert, wenn ein Feed eine ID für eine andere Kategorie wiederverwendet oder sie umbenennt. So erscheint nie ein englischer Titel zur falschen Kategorie.
- `null` bedeutet: Es wird kein englischer Titel gepflegt, das Frontend zeigt `title` (Deutsch).
- Die Feeds (ADR-0036) bleiben rein deutsch.

## Verworfene Alternativen

- **Spalte `categories.title_en` per Migration mit Seed**: Das hätte bestehende Produktionsdaten nachträglich befüllt (PROJECT_GUIDE §6), und `upsertCategories()` müsste die Spalte ausdrücklich schonen. Eine Map im Code ist für einen festen Satz gleichwertig, reviewbar und ohne Datenänderung.
- **Maschinelle Übersetzung nach ADR-0034**: Für rund 30 kurze, stabile Begriffe wäre das unverhältnismäßig. Außerdem bräuchte jeder Titel eine KI-Kennzeichnung in der UI.
- **Übersetzung im Frontend**: Das hätte ein zweites Mapping von Backend-Daten im Client bedeutet, gegen die Trennung Backend/Frontend.

## Konsequenzen

- Der Vertrag wächst additiv. Bestehende Clients ignorieren das Feld.
- Eine neue Kategorie aus dem Feed hat zunächst `title_en = null`, bis sie in der Map ergänzt wird.
- Gecachte Antworten (ADR-0021) enthalten das Feld spätestens nach der nächsten Namensraum-Invalidierung durch einen Import.

# ADR-0007: Öffentliche Identität einer Störung (ID vs. Slug)

- **Status**: Accepted
- **Datum**: 2026-08-16

## Kontext

Der Rebuild-Plan verbietet „interne Datenbank-IDs als einzige langfristige öffentliche Identität". Gleichzeitig prerendert das Frontend heute **statisch** jede Störungs-Detailseite unter `/stoerung/[id]` anhand der numerischen Legacy-ID (`entries()`/`fetchAllDisruptionIds()` in `src/routes/(site)/stoerung/[id]/+page.ts`). Diese URLs sind vermutlich SEO-indexiert (siehe die Sitemap-Generierung im Vorgängersystem).

Eine Änderung des ID-/Slug-Schemas hat damit reale SEO- und URL-Stabilitäts-Konsequenzen, die über die reine API-Vertragsfrage hinausgehen.

## Entscheidung

**Slug mit numerischem Fallback/Redirect.** Die öffentliche Identität einer Störung ist ein lesbarer Slug (z. B. `stoerung/u1-gleisarbeiten-2026-08`), nicht die interne Datenbank-ID. Alte URLs, die auf die frühere numerische Legacy-ID verweisen (heute `/stoerung/[id]`), redirecten auf die neue Slug-URL.

Das erfüllt die Vorgabe „keine internen DB-IDs als alleinige öffentliche Identität" eindeutig, im Unterschied zur verworfenen Alternative „nur numerische ID beibehalten" (siehe „Alternativen" unten). Der Preis dafür ist zusätzlicher Aufwand: eine Slug-Generierungsstrategie, Kollisionsbehandlung und eine Redirect-Tabelle für migrierte historische URLs müssen entworfen werden.

## Konsequenzen

- `Disruption.public_id` (siehe [ARCHITECTURE.md](../ARCHITECTURE.md) §2.1) wird zum Slug — das Feld ist im kanonischen Modell bereits generisch genug angelegt, keine Änderung an der Entität selbst nötig.
- **Slug-Generierungsstrategie und Kollisionsbehandlung** (z. B. Basis aus Linie + Kategorie + Datum, mit Suffix bei Kollision) sind Gegenstand von Phase 2 (Wiener-Linien-Vertical-Slice), sobald die Normalisierung real implementiert wird — hier nur als Konsequenz benannt, nicht spezifiziert.
- **Redirect-Tabelle für migrierte historische numerische URLs** ist Gegenstand von Phase 3 (Historie und selektive Datenmigration) — jede migrierte Legacy-Störung mit einer heute indexierten `/stoerung/[numerische-id]`-URL braucht einen Eintrag, der auf den neu vergebenen Slug verweist, um SEO-Wert und bestehende Links nicht zu brechen.
- **Phase 4 (Frontend-Integration)**: `/stoerung/[id]`-Routing wird real auf Slug-basierte URLs umgestellt; das ist ein eigener, späterer Auftrag im `oeffi`-Repository, hier nur als Abhängigkeit vermerkt.
- Nicht blockierend für Phase 1/2 im Übrigen — die Entscheidung selbst ist getroffen, ihre Umsetzung verteilt sich planmäßig auf spätere Phasen.

## Alternativen

- **Numerische ID beibehalten**, mit einer expliziten Stabilitätsgarantie dokumentiert (z. B. „interne PK bleibt über die Lebensdauer einer Störung stabil, wird nie wiederverwendet") — geringster Migrationsaufwand, aber **verworfen**: verstößt am ehesten gegen den Wortlaut „keine internen DB-IDs als alleinige öffentliche Identität", falls die numerische ID zugleich die interne PK ist, und bietet keine SEO-lesbaren URLs.
- **Rein zufällige öffentliche ID ohne semantischen Bezug**: erwogen, aber nicht weiter ausgeführt, da sie weder die SEO-Lesbarkeit des gewählten Slug-Ansatzes noch die Einfachheit der numerischen-ID-Alternative bietet.

## Nachtrag (2026-09-27)

Die konkrete Slug-Strategie ist in [ADR-0041](./0041-slug-v2.md) festgelegt (v2 für neue Störungen, bestehende Slugs bleiben).

# ADR-0006: Einheitliches Response-Envelope und Pagination-Format

- **Status**: Accepted (bestätigt durch Phase-2-Umsetzung)
- **Datum**: 2026-08-16

## Kontext

Legacy hat heute zwei bestätigte Inkonsistenzen:

1. **Envelope-Asymmetrie**: Die Liste `GET /disruptions` liefert unverpackt `{disruptions:[...]}`, während die Detailansicht `GET /disruptions/{id}` in `{disruption:{...}}` einwickelt. Diese Asymmetrie ist im Frontend-Code selbst als Workaround/Bug-Fix markiert (`// ← fix: Backend wraps in { disruption: ... }`).
2. **Zwei Pagination-Formen**: WL-Störungen nutzen `pagination:{current,last,total,per_page,first,previous,next}` (nullable Objekt), ÖBB-Störungen nutzen ein flaches `{total,page,limit}` ohne explizites „letzte Seite"-Feld.

Der Rebuild-Plan verlangt „konsistente Fehlerantworten" und „begrenzte Pagination" als API-Grundsätze — sinngemäß gilt dieselbe Konsistenzerwartung auch für Erfolgsantworten.

## Entscheidung

Ein einziges Envelope für **alle** `/v1`-Endpunkte, Liste wie Detail:

```
{ data: <object|array>, meta?: {...} }
```

`data` ist bei Listen-Endpunkten ein Array, bei Detail-Endpunkten ein Objekt — die Envelope-Struktur selbst bleibt immer gleich, wodurch generierte Clients (aus der OpenAPI-Datei) keine Sonderfälle pro Endpunkt-Typ mehr brauchen.

Eine einzige Pagination-Form für alle paginierten Listen:

```
{ page, per_page, total_items, total_pages }
```

Legacys `first/previous/next`-Navigationslink-Felder entfallen als redundant zu `page` + Query-Parametern in einer Welt generierter API-Clients (die Navigation typischerweise durch simples Inkrementieren von `page` nachbilden, nicht durch das Parsen von Link-Feldern).

## Konsequenzen

- Positiv: ein Vertrag statt zwei/drei Varianten; einfachere generierte Client-Typen; kein Sonderfall-Code im Frontend mehr nötig, um Liste und Detail unterschiedlich zu entpacken.
- Negativ: Breaking Change gegenüber allen drei Legacy-API-Generationen — für Phase 4 (Frontend-Integration) bedeutet das eine bewusste, einmalige Anpassung aller vier API-Client-Dateien im Frontend, nicht optional.
- `meta` bleibt bewusst optional/flexibel für Endpunkt-spezifische Metadaten (z. B. `revision` bei `/v1/context`, `generated_at` bei `/v1/map`) statt in `data` gepresst zu werden.

## Alternativen

- **Legacy-Envelope-Asymmetrie beibehalten** (kompatibel zu bestehenden Clients): verworfen, da der Rebuild-Plan explizit erlaubt, fehlerhafte/historisch gewachsene Strukturen nicht zu übernehmen, und diese Asymmetrie im Frontend selbst bereits als Fehler behandelt wird.
- **Legacys `pagination`-Objektform für alle Endpunkte übernehmen** (statt einer neuen, schlankeren Form): erwogen, aber verworfen zugunsten der schlankeren Form ohne redundante Navigationslinks, da diese in einer generierten-Client-Welt keinen Mehrwert bieten.

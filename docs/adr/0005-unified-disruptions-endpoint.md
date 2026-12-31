# ADR-0005: Vereinheitlichter `/v1/disruptions`-Endpoint statt anbieterspezifischer Endpunkte

- **Status**: Accepted (bestätigt durch Phase-2-Umsetzung)
- **Datum**: 2026-08-16

## Kontext

Legacy exponiert Wiener-Linien-Störungen über `/api/v2/disruptions` und ÖBB-Störungen über einen vollständig separaten `/api/v2/oebb_disruptions`-Endpunkt mit eigener Pagination-Form. Der Rebuild-Plan verlangt ausdrücklich: „Störungen verschiedener Anbieter werden über ein gemeinsames Modell ausgegeben. Provider und Betreiber werden über Felder und Filter unterschieden, nicht durch vollständig getrennte APIs."

Gleichzeitig gilt die Vorgabe „Kleine Provider-Capabilities" — nicht jeder Provider muss jedes Feld sinnvoll befüllen können, und provider-spezifische Rohfelder dürfen das Kernmodell nicht dominieren (z. B. ÖBBs Bundesland-`states[]`-Liste, die kein WL-Äquivalent hat).

## Entscheidung

Ein einziger `/v1/disruptions`-Endpoint für alle Provider, unterschieden über `provider`- und `operator`-Filterfelder. Kein separater `/oebb_disruptions`.

Für Felder, die nur bei einem einzelnen Provider Sinn ergeben (wie ÖBBs Bundesland-Zustandsliste), wird ein kleines, explizit **nicht-kanonisches** `provider_meta`-JSONB-Feld auf der Disruption- bzw. DisruptionImpact-Entität vorgesehen, mit folgender Policy:

- `provider_meta` wird **niemals** Teil des filterbaren, dokumentierten öffentlichen API-Vertrags (kein OpenAPI-Schema für seinen Inhalt über „beliebiges JSON-Objekt, Struktur variiert je Provider" hinaus).
- Kein Client darf verlangen müssen, `provider_meta` zu lesen, um Kernfunktionalität zu erhalten — alles fachlich Wesentliche muss im kanonischen Modell landen (siehe [ARCHITECTURE.md](../ARCHITECTURE.md) §2.2, z. B. die Aufzugs-Felder in `DisruptionImpact.kind_meta`).
- Diese Policy verhindert, dass `provider_meta` zu einem Schlupfloch wird, über das provider-spezifische Rohfelder doch das öffentliche API-Schema dominieren — die im Rebuild-Plan explizit verbotene Situation.

## Konsequenzen

- Positiv: ein Vertrag statt zweier; Frontend-seitige Filterlogik (heute zwei separate Fetch-Funktionen mit unterschiedlicher Pagination) vereinfacht sich in Phase 4 auf einen Client mit Provider-Filter.
- Negativ: der ÖBB-Adapter (spätere Phase, siehe Rebuild-Plan Phase 5) muss seine Daten vollständig auf das kanonische Modell abbilden, statt eine eigene Response-Form zu behalten — mehr initialer Übersetzungsaufwand als ein separater Endpoint hätte.
- Offene Frage: ob ÖBBs Bundesland-Liste über `DisruptionImpact`-Zeilen mit `precision='area'` oder über `provider_meta` abgebildet wird — wird beim tatsächlichen ÖBB-Adapter (spätere Phase) entschieden, hier nur als Optionsraum benannt.

## Alternativen

- **Separate `/v1/disruptions` und `/v1/oebb-disruptions` beibehalten**: verworfen, da explizit im Rebuild-Plan ausgeschlossen.
- **`provider_meta` vollständig weglassen, jeden Provider zwingen, sich vollständig ins Kernschema zu pressen**: verworfen als zu unflexibel — ein kleines, klar abgegrenztes Escape-Hatch ist pragmatischer als ein ständig wachsendes Kernschema für jede Provider-Eigenheit.

## Nachtrag 2026-09-16 (ADR-0027)

Konkretes Beispiel für "fachlich Wesentliches muss im kanonischen Modell
landen" oben: `Disruption` bekam `location_scope`/`affected_stations` —
eine aus Wiener Linien' `provider_meta.relatedStops` serverseitig
aufgelöste, provider-neutral gedachte Ortsangabe. Die _rohen_ RBLs bleiben
weiterhin ausschließlich in `provider_meta` und werden nie öffentlich
exponiert — nur ihre Auflösung (Station/Richtung) wandert ins kanonische
Modell. Details und Abgrenzung zu ADR-0023s eigenem, enger gefasstem
RBL-Filter: siehe ADR-0027.

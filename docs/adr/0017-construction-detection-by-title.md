# ADR-0017: Bauarbeiten-Erkennung am Titel, nicht mehr an die Kategorie 13296 gebunden

- **Status**: Accepted
- **Datum**: 2026-08-30

## Kontext

Auslöser waren zwei konkrete Meldungen:
`3a-bauarbeiten-betrieb-ab-stephansplatz-2026-08` und
`3a-bauarbeiten-betrieb-bis-riemergasse-2026-08` erschienen unter „Akut", obwohl ihr Titel
(„Bauarbeiten\nBetrieb ab Stephansplatz >") eindeutig eine Baustelle ist: „auch wenn sie kurz
sind, sind es keine akut meldungen im sinne eines users."

Beide Meldungen stammen aus dem Echtzeit-Feed (`trafficInfoList`, Quelle `wl_traffic`) mit
Kategorie 3 („Störung Kurz"). `classifyDisruptionKind()` wandte die Titel-Regel
(`CONSTRUCTION_TITLE_PATTERN`) bisher **nur** an, wenn `categoryId === 13296` — also nur für
Meldungen aus dem News-Feed. WL vergibt Kategorie 3 aber sowohl für kurzfristige
Baustellensperren als auch für fachlich völlig andere kurze Störungen (z. B.
Rettungseinsätze) — die Kategorie allein trägt hier keine verlässliche Information.

Gegen den echten Bestand gemessen (165 aktive Meldungen, `GET /v1/disruptions`, 2026-08-30):
18 der 23 Meldungen mit Kategorie 3 ohne „arbeiten" im bisherigen Muster tragen tatsächlich
„Bauarbeiten"/„Gleisbauarbeiten" im Titel. Die verbleibenden 10 „echt akuten" Kategorie-3/2/-3-
Meldungen (4× Rettungseinsatz, „Fahrtbehinderung", mehrere „Busse halten"/„Ersatzverkehr",
1× ÖBB-Streckeninfo) enthalten kein Bau-Wort.

Geprüfte Alternative: `attributes.reason` aus dem WL-Feed würde den Grund sauber liefern,
ist aber laut Stichprobe im Live-Bestand für Verkehrsmeldungen durchgängig `null` — das Feld
wird von WL nur für Aufzugsmeldungen befüllt (siehe `mapElevatorAttributes` in
`providers/wiener-linien/mapping.ts`, dort auch der einzige Verwendungsort). Der Titel bleibt
damit das einzige verfügbare Signal.

## Entscheidung

### 1. Titel-Regel gilt für alle Kategorien, nicht mehr nur 13296

`CONSTRUCTION_TITLE_PATTERN` wird nach dem Kategorie-Ausschluss (Aufzüge, 99/-2, „Störung
Lang" ohne `resume_time`) unbedingt geprüft — unabhängig davon, aus welchem Feed/welcher
Kategorie die Meldung stammt:

```ts
if (CONSTRUCTION_TITLE_PATTERN.test(title)) {
  return DISRUPTION_KIND.CONSTRUCTION
}
```

### 2. Das Muster wird im Gegenzug enger

Das bisherige `/rbeiten/` matchte jedes Wort auf „-arbeiten", auch „Aufräumarbeiten" oder
„Bergungsarbeiten" nach einem Vorfall — im News-Feed (nur Ankündigungen) folgenlos, im
Echtzeit-Feed (kann auch echte akute Vorfälle enthalten) wäre das ein neuer
Fehlklassifikations-Weg gewesen, sobald die Bindung an Kategorie 13296 fällt. Neues Muster:

```ts
const CONSTRUCTION_TITLE_PATTERN = /(bau|gleis)arbeiten|baustelle/i
```

Bewusst weiterhin nur belegte Formulierungen, keine Erweiterung auf Vorrat — dieselbe
Disziplin wie bei `STOP_CHANGE_ACTION_PATTERN` (ADR-0014 §2, ADR-0016 §2).

Eine 13296-Meldung namens „Sanierungsarbeiten" wäre vorher `construction`, ist jetzt
`disruption` → über `is_news` weiterhin „Geplant" (ADR-0016) — für eine Ankündigung
folgenlos, kein Verlust an Aussagekraft für Nutzer.

### 3. Version-Bump und Reklassifizierung

`CLASSIFIER_VERSION` (`domain/kind-classifier.ts`) wird von 3 auf 4 gebumpt. Der
Reklassifizierungs-Mechanismus aus ADR-0016 (`domain/reclassification.ts`,
`cli/reclassify-disruptions.ts`) wird hier zum ersten Mal für `kind` selbst gebraucht (bisher
nur für `is_stop_change`) — kein neuer Code nötig, nur ein Lauf nach dem Deploy:

```
pnpm db:reclassify-disruptions          # Dry-Run, Ausgabe prüfen
pnpm db:reclassify-disruptions --force
```

Erwartete Größenordnung laut obiger Messung: ca. 17 Meldungen wechseln
`disruption → construction`.

## Konsequenzen

- Keine Schema-/API-Änderung — reine Regeländerung innerhalb von `classifyDisruptionKind()`.
- Rückwirkende Korrektur erfordert wie schon bei ADR-0016 einen manuellen CLI-Lauf.
- Offene Frage für eine mögliche spätere Aufgabe: die fünf verbleibenden „Busse halten
  …"/„Ersatzverkehr"-Kategorie-3-Meldungen ohne erkennbares Bau-Wort bleiben „Akut". Das ist
  fachlich vertretbar (kurzfristig, aktuell wirksam), aber nicht mit letzter Sicherheit
  geprüft — erst ändern, wenn ein konkretes Beispiel als falsch eingeordnet gemeldet wird.

## Alternativen

- **`attributes.reason` als Erkennungssignal**: verworfen — im Live-Bestand für
  Verkehrsmeldungen durchgängig `null`, nur für Aufzüge befüllt.
- **Titel-Regel weiterhin nur für 13296, zusätzliche Sonderregel für Kategorie 3**: verworfen
  zugunsten einer einzigen, kategorieunabhängigen Regel — zwei parallele Titel-Muster für
  denselben fachlichen Fall wären schwerer zu pflegen und zu testen als ein enger gefasstes,
  gemeinsames Muster.
- **Loses Muster (`/rbeiten/`) beibehalten**: verworfen — sobald die Kategorie-Bindung
  entfällt, hätte es echte akute Vorfälle mit „-arbeiten"-Wortbestandteilen
  („Aufräumarbeiten") fehlklassifiziert.
